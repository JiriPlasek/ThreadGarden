//! Translate only the text and optional reference supplied by the standalone
//! chat into a Responses API call. No project, agent session, or server tools.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::Cursor;
use std::time::Duration;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    User,
    Assistant,
}

#[derive(Deserialize)]
pub(crate) struct Message {
    role: Role,
    text: String,
}

#[derive(Serialize)]
pub(crate) struct Reply {
    text: String,
    images: Vec<String>,
}

const MAX_TEXT: usize = 256 * 1024;
const MAX_PNG: usize = 16 * 1024 * 1024;
const MAX_RESPONSE: usize = 32 * 1024 * 1024;
const BAD_IMAGE: &str = "Expected a PNG image of up to 16 MB.";
const BAD_RESPONSE: &str = "OpenAI did not return a readable response. Try again.";

/// Check the image at both boundaries. Only accept bounded, decodable PNGs
/// for viewing, re-uploading and saving through the native file chooser.
pub(super) fn png_bytes(data: &str) -> Result<Vec<u8>, String> {
    if data.len() > MAX_PNG.div_ceil(3) * 4 {
        return Err(BAD_IMAGE.into());
    }
    let bytes = STANDARD.decode(data).map_err(|_| BAD_IMAGE)?;
    if bytes.len() > MAX_PNG {
        return Err(BAD_IMAGE.into());
    }
    let mut decoder = png::Decoder::new(Cursor::new(&bytes));
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let mut reader = decoder.read_info().map_err(|_| BAD_IMAGE)?;
    if reader.info().animation_control.is_some()
        || reader.info().width.max(reader.info().height) > 8192
        || reader
            .output_buffer_size()
            .is_none_or(|n| n > 64 * 1024 * 1024)
    {
        return Err(BAD_IMAGE.into());
    }
    while reader.next_row().map_err(|_| BAD_IMAGE)?.is_some() {}
    reader.finish().map_err(|_| BAD_IMAGE)?;
    Ok(bytes)
}

fn request(
    messages: Vec<Message>,
    image: bool,
    reference: Option<String>,
) -> Result<Value, String> {
    if messages.len() > 200 || messages.iter().map(|m| m.text.len()).sum::<usize>() > MAX_TEXT {
        return Err("Chat context is too long. Shorten your message or start a new chat.".into());
    }
    if !messages
        .last()
        .is_some_and(|m| matches!(m.role, Role::User) && !m.text.trim().is_empty())
    {
        return Err("Write a message before sending.".into());
    }
    let mut input: Vec<Value> = messages
        .into_iter()
        .filter(|m| !m.text.is_empty())
        .map(|m| json!({"role": m.role, "content": m.text}))
        .collect();
    if let Some(data) = reference {
        png_bytes(&data)?;
        let content = &mut input.last_mut().expect("checked final prompt")["content"];
        *content = json!([
            {"type": "input_text", "text": content.take()},
            {"type": "input_image", "image_url": format!("data:image/png;base64,{data}")}
        ]);
    }

    let mut body = json!({"model": "gpt-5.4-mini", "input": input, "store": false});
    if image {
        body["tools"] = json!([{"type": "image_generation", "model": "gpt-image-2.5-flare", "output_format": "png"}]);
        body["tool_choice"] = json!({"type": "image_generation"});
    }
    Ok(body)
}

fn reply(body: &[u8]) -> Result<Reply, String> {
    let parsed: Value = serde_json::from_slice(body).map_err(|_| BAD_RESPONSE)?;
    if parsed["status"] != "completed" {
        return Err("OpenAI could not finish this request. Try a shorter prompt.".into());
    }
    let mut parts = Vec::new();
    let mut images = Vec::new();
    for item in parsed["output"].as_array().ok_or(BAD_RESPONSE)? {
        match item["type"].as_str() {
            Some("message") => {
                for part in item["content"].as_array().ok_or(BAD_RESPONSE)? {
                    let text = match part["type"].as_str() {
                        Some("output_text") => part["text"].as_str(),
                        Some("refusal") => part["refusal"].as_str(),
                        _ => None,
                    };
                    if let Some(text) = text {
                        parts.push(text);
                    }
                }
            }
            Some("image_generation_call") => {
                let data = item["result"]
                    .as_str()
                    .ok_or("Image generation failed. Try a different prompt.")?;
                png_bytes(data)?;
                images.push(data.to_owned());
            }
            _ => {}
        }
    }
    let text = parts.join("\n\n");
    if text.trim().is_empty() && images.is_empty() {
        return Err(BAD_RESPONSE.into());
    }
    Ok(Reply { text, images })
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "OpenAI took too long to respond. Check your connection.".into()
    } else {
        "Could not reach OpenAI. Check your connection.".into()
    }
}

// API errors can echo part of an invalid key. Never send the error body to
// the webview or logs, and never retry a potentially billable operation.
fn status_error(status: u16) -> String {
    match status {
        400 | 422 => "OpenAI rejected the request. Check the prompt and any reference image.",
        401 => "OpenAI rejected the API key. Replace it with a valid key.",
        403 | 404 => "Check that your API project has access to the requested model. Image generation may require organization verification.",
        429 => "OpenAI hit a usage limit. Check API credits or try again later.",
        _ => return format!("OpenAI request failed (HTTP {status}). Try again later."),
    }.into()
}

pub(super) async fn send(
    key: String,
    messages: Vec<Message>,
    image: bool,
    reference: Option<String>,
) -> Result<Reply, String> {
    let payload = request(messages, image, reference)?;
    // reqwest uses rustls-no-provider like the Tauri updater. A chat may be
    // the first HTTPS request, before the updater has installed its provider.
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(network_error)?;
    let mut response = client
        .post("https://api.openai.com/v1/responses")
        .bearer_auth(key)
        .json(&payload)
        .send()
        .await
        .map_err(network_error)?;
    if !response.status().is_success() {
        return Err(status_error(response.status().as_u16()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if body.len() + chunk.len() > MAX_RESPONSE {
            return Err("OpenAI response exceeded 32 MB. Ask for a smaller image.".into());
        }
        body.extend_from_slice(&chunk);
    }
    reply(&body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(text: &str) -> Message {
        Message {
            role: Role::User,
            text: text.into(),
        }
    }

    fn png() -> String {
        let mut bytes = vec![];
        let encoder = png::Encoder::new(&mut bytes, 1, 1);
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&[127]).unwrap();
        writer.finish().unwrap();
        STANDARD.encode(bytes)
    }

    #[test]
    fn chat_sends_only_messages_without_tools_or_stored_context() {
        let messages = json!([
            {"role":"user","text":"Hello"},
            {"role":"assistant","text":"Hi"},
            {"role":"user","text":"Continue"}
        ]);
        let request = request(serde_json::from_value(messages).unwrap(), false, None).unwrap();
        assert_eq!(
            request,
            json!({
                "model":"gpt-5.4-mini",
                "store":false,
                "input":[
                    {"role":"user","content":"Hello"},
                    {"role":"assistant","content":"Hi"},
                    {"role":"user","content":"Continue"}
                ]
            })
        );
        for role in ["system", "developer", "tool", "codex", "claude"] {
            assert!(
                serde_json::from_value::<Message>(json!({"role":role,"text":"Hello"})).is_err()
            );
        }
    }

    #[test]
    fn image_mode_forces_image_generation_and_attaches_only_the_requested_reference() {
        let image = png();
        let create = request(vec![user("Draw a leaf")], true, None).unwrap();
        assert_eq!(create["input"][0]["content"], "Draw a leaf");
        assert_eq!(create["tool_choice"], json!({"type":"image_generation"}));
        assert_eq!(create["tools"].as_array().unwrap().len(), 1);
        assert_eq!(create["tools"][0]["output_format"], "png");
        let edit = request(
            vec![
                user("Draw a leaf"),
                Message {
                    role: Role::Assistant,
                    text: "".into(),
                },
                user("Change its colour"),
            ],
            true,
            Some(image.clone()),
        )
        .unwrap();
        assert_eq!(
            edit["input"][1]["content"],
            json!([
                {"type":"input_text","text":"Change its colour"},
                {"type":"input_image","image_url":format!("data:image/png;base64,{image}")}
            ])
        );
        assert!(request(vec![user("Change it")], true, Some("bad".to_string())).is_err());
    }

    #[test]
    fn invalid_or_oversized_context_is_refused_locally() {
        assert!(request(vec![], false, None).is_err());
        assert!(request(vec![user("  ")], false, None).is_err());
        assert!(request(vec![user(&"x".repeat(MAX_TEXT + 1))], false, None).is_err());
        assert!(request((0..201).map(|_| user("ok")).collect(), false, None).is_err());
    }

    #[test]
    fn handles_mixed_output_or_refusal_and_drops_invalid_images() {
        let image = png();
        let response = json!({"status":"completed","output":[
            {"type":"reasoning","text":"hidden"},
            {"type":"image_generation_call","result":image},
            {"type":"message","content":[{"type":"output_text","text":"Here it is."}]}
        ]});
        let parsed = reply(response.to_string().as_bytes()).unwrap();
        assert_eq!(parsed.text, "Here it is.");
        assert_eq!(parsed.images, [image]);
        let refusal = json!({"status":"completed","output":[
            {"type":"message","content":[{"type":"refusal","refusal":"No."}]}
        ]});
        assert_eq!(reply(refusal.to_string().as_bytes()).unwrap().text, "No.");
        let mut invalid = response;
        invalid["output"][1]["result"] = json!(STANDARD.encode(b"\x89PNG\r\n\x1a\ntruncated"));
        assert!(reply(invalid.to_string().as_bytes()).is_err());
        assert!(reply(br#"{"status":"incomplete","output":[]}"#).is_err());
    }
}

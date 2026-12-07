import { describe, expect, it } from 'vitest';
import { parseTaskNotification, taskNotificationFields } from '../src/task-notification.js';

describe('parseTaskNotification', () => {
  it('requires the complete envelope and decodes fields without interpreting markup', () => {
    expect(
      parseTaskNotification('prefix <task-notification><summary>x</summary></task-notification>'),
    ).toBeUndefined();
    expect(parseTaskNotification('<task-notification><summary>x</summary>')).toBeUndefined();
    expect(parseTaskNotification('<task-notifications><summary>x</summary>')).toBeUndefined();
    expect(
      parseTaskNotification(
        ' <task-notification><task-id>a</task-id><tool-use-id>b</tool-use-id><status>completed</status><summary>A &amp; B &lt;ok&gt; &#33; &#x1F600;</summary></task-notification> ',
      ),
    ).toEqual({
      taskId: 'a',
      toolUseId: 'b',
      status: 'completed',
      summary: 'A & B <ok> ! \u{1f600}',
    });
  });

  it('accepts attributes on the envelope tag, as the service does', () => {
    expect(
      parseTaskNotification(
        '<task-notification version="2" source=\'cli\'>\n<task-id>t</task-id>\n<status>failed</status>\n<summary>Boom</summary>\n</task-notification>',
      ),
    ).toEqual({ taskId: 't', status: 'failed', summary: 'Boom' });
    // An attribute needs a space before it: this is another tag.
    expect(
      parseTaskNotification('<task-notification-x><status>done</status></task-notification-x>'),
    ).toBeUndefined();
  });

  it('keeps unknown status and missing fields honest', () => {
    expect(
      parseTaskNotification('<task-notification><status>future</status></task-notification>'),
    ).toEqual({ status: 'future', summary: '' });
    expect(
      parseTaskNotification(
        '<task-notification><summary>&#99999999999; &mystery;</summary></task-notification>',
      )?.summary,
    ).toBe('&#99999999999; &mystery;');
    // XML entity names are case-sensitive, and no character is number 0.
    expect(
      parseTaskNotification(
        '<task-notification><summary>&AMP; &Lt; &#0; &#x0; &#X41; &amp;</summary></task-notification>',
      )?.summary,
    ).toBe('&AMP; &Lt; &#0; &#x0; A &');
  });

  it('reads the fields of an envelope the caller has already opened', () => {
    expect(taskNotificationFields('<summary> Done &#39;x&#39; </summary>')).toEqual({
      summary: "Done 'x'",
    });
  });
});

; Hooks for the Windows NSIS installer (setup.exe), set as
; bundle > windows > nsis > installerHooks in tauri.bundle.conf.json. Tauri's
; installer.nsi template includes this file after its utils.nsh and
; Win\RestartManager.nsh, so their macros and its $PassiveMode are available
; where the hooks are inserted.
;
; The installer replaces threadgarden-node.exe, the bundled Node that runs the
; service (and whisper\whisper-cli.exe, the dictation engine, which runs only
; while a recording is transcribed). The app starts the service detached, so it
; outlives the app (and the template's own check, which only closes the app), and a running service keeps
; its exe locked: setup.exe run by hand failed with "Error writing to file".
; The self-update avoids this by stopping the service (service.shutdown with
; stopAll, then waiting for its pid) before it starts setup.exe; an installer
; can't speak the service's protocol, so it ends the processes instead, as the
; template does for the app. Chats that were running show as interrupted and
; resume in one click.
;
; Only processes running these files of this install are found (the Restart
; Manager matches the exact path, not the exe name), so other users' apps, and
; a headless Threadgarden with its own Node, are left alone. During a
; self-update (/P /UPDATE) the service has already exited and the app is
; exiting: this asks nothing and at most ends the app's last moments, as the
; template's check would.

!define TG_SERVICE_EXE "threadgarden-node.exe"
!define TG_WHISPER_EXE "whisper-cli.exe"
!define TG_RUNNING "${PRODUCTNAME} is running.$\n$\nClick OK to close it and stop its service. Chats running on this PC stop; you can resume them afterwards."
!define TG_CANCELLED "${PRODUCTNAME} is running. Quit it from the tray, then try again."
!define TG_NOT_STOPPED "Couldn't stop ${PRODUCTNAME}. Quit it from the tray (or end ${TG_SERVICE_EXE} in Task Manager), then try again."

; Ends the app and its service, both run from $INSTDIR, asking first unless the
; installer runs silent or passive. One question covers both, and Cancel
; aborts the (un)installation.
!macro TG_STOP_RUNNING_THREADGARDEN
  !insertmacro RestartManager_StartSession $R0
  ${If} $R0 != ""
    !insertmacro RestartManager_RegisterFile $R0 "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro RestartManager_RegisterFile $R0 "$INSTDIR\${TG_SERVICE_EXE}"
    !insertmacro RestartManager_RegisterFile $R0 "$INSTDIR\whisper\${TG_WHISPER_EXE}"
    System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
    ; ERROR_SUCCESS: none of them runs; ERROR_MORE_DATA: some do.
    ${If} $0 = ${ERROR_MORE_DATA}
      StrCpy $R1 1
      ${IfNot} ${Silent}
      ${AndIf} $PassiveMode <> 1
        ${If} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "${TG_RUNNING}" IDCANCEL`
          StrCpy $R1 0
        ${EndIf}
      ${EndIf}
      ${If} $R1 = 0
        !insertmacro RestartManager_EndSession $R0
        Abort "${TG_CANCELLED}"
      ${EndIf}
      System::Call 'RSTRTMGR::RmShutdown(p R0, i ${RmForceShutdown}, p 0) i .r0'
      ${If} $0 <> 0
        !insertmacro RestartManager_EndSession $R0
        ${IfNot} ${Silent}
          MessageBox MB_ICONSTOP "${TG_NOT_STOPPED}"
        ${EndIf}
        Abort "${TG_NOT_STOPPED}"
      ${EndIf}
    ${EndIf}
    !insertmacro RestartManager_EndSession $R0
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro TG_STOP_RUNNING_THREADGARDEN
!macroend

; An uninstall would otherwise leave the service running and its exe behind.
!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro TG_STOP_RUNNING_THREADGARDEN
!macroend

; Custom NSIS hooks for ZeroDrop Windows Installer
; Fixes uninstall failing if the user manually moved the ZeroDrop installation folder after install.
!macro customUnInit
  ; On uninstaller launch, NSIS sets $OUTDIR to the folder where "Uninstall ZeroDrop.exe" actually resides
  ; before initMultiUser overwrites $INSTDIR with the stale InstallLocation from the registry.
  ; If $INSTDIR no longer contains ZeroDrop.exe but $OUTDIR does, switch $INSTDIR to the moved folder!
  IfFileExists "$INSTDIR\ZeroDrop.exe" +4 0
    IfFileExists "$OUTDIR\ZeroDrop.exe" 0 +3
      StrCpy $INSTDIR "$OUTDIR"
      DetailPrint "Detected moved ZeroDrop folder; uninstalling from: $INSTDIR"
!macroend

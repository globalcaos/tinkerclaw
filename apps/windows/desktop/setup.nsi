Unicode true
RequestExecutionLevel user
!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
Var ExtractOnly
!define NAME "TinkerClaw ${VERSION}"
!define REG "Software\Microsoft\Windows\CurrentVersion\Uninstall\TinkerClaw-${VERSION}"
!define RUN "Software\Microsoft\Windows\CurrentVersion\Run"
Name "${NAME}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "TinkerClaw"
VIAddVersionKey "FileDescription" "TinkerClaw for Windows x64"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "TinkerClaw contributors"
OutFile "TinkerClaw-${VERSION}-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\TinkerClaw\${VERSION}"
SetCompressor zlib
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\TinkerClaw.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Open TinkerClaw"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

!macro CheckRunning
  System::Call 'kernel32::OpenMutexW(i 0x100000,i 0,w "Local\TinkerClaw.Desktop") p.r0'
  ${If} $0 P<> 0
    System::Call 'kernel32::CloseHandle(p r0)'
    MessageBox MB_OK|MB_ICONEXCLAMATION "Choose Stop and quit in TinkerClaw first." /SD IDOK
    Abort
  ${EndIf}
  ${If} ${FileExists} "$LOCALAPPDATA\TinkerClaw\profile\current"
    MessageBox MB_OK|MB_ICONEXCLAMATION "Open TinkerClaw and choose Stop and quit before you continue." /SD IDOK
    Abort
  ${EndIf}
!macroend

Function .onInit
  ; QA runs this same executable in a private folder without registering it.
  ${GetParameters} $0
  ${If} $0 == "/EXTRACT"
    SetSilent silent
    StrCpy $ExtractOnly "1"
    StrCpy $INSTDIR "$EXEDIR\TinkerClaw-${VERSION}"
  ${Else}
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\TinkerClaw\${VERSION}"
  ${EndIf}
  ${IfNot} ${RunningX64}
    MessageBox MB_OK "TinkerClaw needs Windows x64." /SD IDOK
    Abort
  ${EndIf}
  ${If} $ExtractOnly != "1"
    !insertmacro CheckRunning
  ${EndIf}
  IfFileExists "$INSTDIR\*.*" 0 fresh
    ${If} $ExtractOnly == "1"
      ; Unattended extraction cannot show a dialog on a shared desktop.
      SetErrorLevel 12
      Quit
    ${EndIf}
    MessageBox MB_OK "This version already exists. Open it from Start or uninstall it before installing again." /SD IDOK
    Abort
  fresh:
FunctionEnd

Section "TinkerClaw (required)" Core
  SectionIn RO
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "payload\*"
  ${If} $ExtractOnly == "1"
    Return
  ${EndIf}
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\TinkerClaw.exe"
  WriteRegStr HKCU "${REG}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${REG}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${REG}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${REG}" "DisplayIcon" "$INSTDIR\TinkerClaw.exe"
SectionEnd

Section /o "Start this version when I sign in to Windows" Startup
  ${If} $ExtractOnly != "1"
    WriteRegStr HKCU "${RUN}" "TinkerClawDesktop" '"$INSTDIR\TinkerClaw.exe"'
  ${EndIf}
SectionEnd

Function un.onInit
  !insertmacro CheckRunning
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\TinkerClaw\${VERSION}" own
    Abort
  own:
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  ReadRegStr $0 HKCU "${RUN}" "TinkerClawDesktop"
  ${If} $0 == '"$INSTDIR\TinkerClaw.exe"'
    DeleteRegValue HKCU "${RUN}" "TinkerClawDesktop"
  ${EndIf}
  DeleteRegKey HKCU "${REG}"
  Delete "$SMPROGRAMS\${NAME}.lnk"
  !include "remove-files.nsh"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd

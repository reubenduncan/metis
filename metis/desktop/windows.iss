[Setup]
AppId={{18F090FD-505B-41C5-879F-FED90A2FF1D9}
AppName=Metis
AppVersion={#MetisVersion}
DefaultDirName={localappdata}\Programs\Metis
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0
Compression=lzma2
SolidCompression=yes
CloseApplications=yes
RestartApplications=no
ChangesAssociations=yes
UninstallDisplayIcon={app}\Metis.exe
OutputBaseFilename=Metis-{#MetisVersion}-x64-setup
#ifdef MetisSign
SignTool=metis
SignedUninstaller=yes
#endif

[Files]
Source: "{#MetisAppDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Metis"; Filename: "{app}\Metis.exe"

[Registry]
Root: HKCU; Subkey: "Software\Classes\metis"; ValueType: string; ValueData: "URL:Metis Reference"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\metis"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\metis\shell\open\command"; ValueType: string; ValueData: """{app}\Metis.exe"" -- ""%1"""

[Code]
const
  VCRuntimeKey = 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64';

function HasVCRuntime(RootKey: Integer): Boolean;
var
  Installed: Cardinal;
  Minor: Cardinal;
begin
  Result := RegQueryDWordValue(RootKey, VCRuntimeKey, 'Installed', Installed) and (Installed = 1) and
    RegQueryDWordValue(RootKey, VCRuntimeKey, 'Minor', Minor) and (Minor >= 20);
end;

function InitializeSetup(): Boolean;
begin
  Result := HasVCRuntime(HKLM64) or HasVCRuntime(HKLM32);
  if not Result then
    SuppressibleMsgBox('Install the Microsoft Visual C++ v14 Redistributable (x64), then run Metis Setup again.',
      mbError, MB_OK, IDOK);
end;

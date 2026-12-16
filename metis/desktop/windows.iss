#define MetisId "18F090FD-505B-41C5-879F-FED90A2FF1D9"

[Setup]
AppId={{{#MetisId}}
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
SetupMutex=MetisReferenceManagerSetup
ChangesAssociations=yes
UninstallDisplayIcon={app}\Metis.exe
OutputBaseFilename=Metis-{#MetisVersion}-x64-setup
#ifdef MetisSign
SignTool=metis
SignedUninstaller=yes
#endif

[Files]
Source: "{#MetisAppInventory}"; DestDir: "{tmp}"; DestName: "metis-app-inventory.txt"; Flags: dontcopy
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
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{{#MetisId}}_is1';
  ReparsePoint = $400;

var
  ReplaceInstalledPayload: Boolean;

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

function OrdinaryDirectory(Path: String): Boolean;
var
  Entry: TFindRec;
begin
  Result := False;
  if FindFirst(Path, Entry) then begin
    Result := (Entry.Attributes and (FILE_ATTRIBUTE_DIRECTORY or ReparsePoint)) = FILE_ATTRIBUTE_DIRECTORY;
    FindClose(Entry);
  end;
end;

procedure FindObsoleteEntries(const Root, Subdir: String; Inventory, Obsolete: TStringList);
var
  Entry: TFindRec;
  RelativePath: String;
begin
  if not FindFirst(Root + Subdir + '*', Entry) then Exit;
  try
    repeat
      if (Entry.Name <> '.') and (Entry.Name <> '..') and ((Entry.Attributes and ReparsePoint) = 0) then begin
        RelativePath := Subdir + Entry.Name;
        if (Entry.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
          FindObsoleteEntries(Root, AddBackslash(RelativePath), Inventory, Obsolete);
        if Inventory.IndexOf(RelativePath) < 0 then
          Obsolete.Add(RelativePath);
      end;
    until not FindNext(Entry);
  finally
    FindClose(Entry);
  end;
end;

procedure PruneInstalledPayload;
var
  Resources, Payload, Path: String;
  Inventory, Obsolete: TStringList;
  I: Integer;
  Removed: Boolean;
begin
  Resources := ExpandConstant('{app}\resources');
  Payload := Resources + '\app';
  if not OrdinaryDirectory(Resources) or not OrdinaryDirectory(Payload) then Exit;
  ExtractTemporaryFile('metis-app-inventory.txt');
  Inventory := TStringList.Create;
  Obsolete := TStringList.Create;
  try
    Inventory.LoadFromFile(ExpandConstant('{tmp}\metis-app-inventory.txt'));
    if Inventory.IndexOf('package.json') < 0 then RaiseException('Metis Setup has an incomplete application inventory.');
    Inventory.Sorted := True;
    FindObsoleteEntries(AddBackslash(Payload), '', Inventory, Obsolete);
    for I := 0 to Obsolete.Count - 1 do begin
      Path := AddBackslash(Payload) + Obsolete[I];
      if DirExists(Path) then Removed := RemoveDir(Path)
      else Removed := DeleteFile(Path);
      if not Removed then RaiseException('Metis Setup could not remove the obsolete file or directory ' + Path);
    end;
  finally
    Obsolete.Free;
    Inventory.Free;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  InstalledAt: String;
begin
  if CurStep = ssInstall then begin
    ReplaceInstalledPayload := RegQueryStringValue(HKCU, UninstallKey, 'InstallLocation', InstalledAt) and
      (CompareText(AddBackslash(InstalledAt), AddBackslash(ExpandConstant('{app}'))) = 0);
  end;
  // Prune only an existing Metis payload, once Setup has copied the replacement files.
  if (CurStep = ssPostInstall) and ReplaceInstalledPayload then PruneInstalledPayload;
end;

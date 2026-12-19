; FastDownload 1.2.1 graphical installer (Inno Setup 6.7.4+)
; Build with installer\build.ps1. Keep this file UTF-8 with BOM for Chinese literals.

#define MyAppName "FastDownload"
#define MyAppVersion "1.2.1"
#define MyAppPublisher "FastDownload"
#define MyAppExeName "FastDownload.Manager.exe"
#ifndef StageDir
  #define StageDir AddBackslash(SourcePath) + "..\build\staging"
#endif
#ifndef OutputDir
  #define OutputDir AddBackslash(SourcePath) + "..\dist"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename "FastDownload-1.2.1-Setup-x64"
#endif
#ifdef TestBuild
  #define MyAppId "{{C8F7D4E3-7B2D-4B3F-8B6C-8D3A5E9F2B31}"
  #define MyDefaultDir "{localappdata}\FastDownload-Test"
#else
  #define MyAppId "{{B7E6E3D2-6A1C-4A2E-9A5B-7C2F4D8E1A20}"
  #define MyDefaultDir "{localappdata}\FastDownload"
#endif

[Setup]
AppId={#MyAppId}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
VersionInfoVersion=1.2.1.0
VersionInfoProductVersion=1.2.1.0
VersionInfoTextVersion=1.2.1
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription={#MyAppName} {#MyAppVersion} Setup
VersionInfoProductName={#MyAppName}
DefaultDirName={#MyDefaultDir}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
DisableReadyPage=no
AllowNoIcons=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.18362
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
SetupIconFile=assets\FastDownload.ico
UninstallDisplayIcon={app}\{#MyAppExeName},0
UninstallDisplayName={#MyAppName}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
UsePreviousAppDir=yes
UsePreviousTasks=yes
SetupLogging=yes
CloseApplications=no
RestartApplications=no
SetupMutex=FastDownloadSetupMutex

[Languages]
Name: "chinesesimplified"; MessagesFile: "assets\ChineseSimplified.isl"

[Tasks]
Name: "startup"; Description: "登录 Windows 时自动启动 FastDownload 下载服务（推荐）"; GroupDescription: "开机启动："

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Excludes: "extension,extension\*"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\extension\*"; DestDir: "{app}\extension-1.2.1"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\extension\*"; DestDir: "{app}\extension"; Flags: ignoreversion recursesubdirs createallsubdirs; Check: ShouldSeedLegacyExtensionPath
Source: "{#StageDir}\FastDownload.Manager.exe"; DestDir: "{tmp}"; DestName: "FastDownload.Manager.exe"; Flags: dontcopy noencryption ignoreversion

[Run]
Filename: "https://microsoftedge.microsoft.com/addons/detail/0RDCKF410B1K"; Description: "打开 Microsoft Edge 加载项商店（安装或更新 FastDownload 扩展）"; Flags: postinstall shellexec skipifsilent

[UninstallRun]
Filename: "{app}\FastDownload.Manager.exe"; Parameters: "uninstall-cleanup --root ""{app}""{code:GetUninstallExtraParams}"; Flags: runhidden waituntilterminated; RunOnceId: "FastDownloadUninstallCleanup"

[Code]
var
  ManagerExe: String;
  ManagerLog: String;
  BackupBase: String;
  Prepared: Boolean;
  Finalized: Boolean;
  RolledBack: Boolean;
  RemoveUserData: Boolean;

function GetParamValue(const Name, Default: String): String;
var
  Value: String;
begin
  Value := ExpandConstant('{param:' + Name + '|' + Default + '}');
  Result := Trim(Value);
end;

function IsIsolatedBuild(): Boolean;
begin
#ifdef TestBuild
  Result := True;
#else
  Result := False;
#endif
end;

function ShouldSeedLegacyExtensionPath: Boolean;
begin
  // Never overwrite an existing unpacked 1.1.x extension at {app}\extension:
  // Edge loads that directory directly and its storage is keyed by its ID.
  // Fresh installs still get a ready-to-load extension here; every install
  // also gets the immutable 1.2.1 snapshot in {app}\extension-1.2.1.
  Result := not FileExists(ExpandConstant('{app}\extension\manifest.json'));
end;

function GetBackupBase(): String;
var
  Value: String;
begin
  Value := GetParamValue('BACKUPBASE', '');
  if Value = '' then
    Value := ExpandConstant('{localappdata}\FastDownload-SetupBackups');
  Result := Value;
end;

function BuildManagerParams(const Action, Extra: String): String;
var
  Params: String;
begin
  Params := Action + ' --root "' + ExpandConstant('{app}') + '" --backup-base "' + BackupBase + '" --log "' + ManagerLog + '"';
  if IsIsolatedBuild() then
  begin
    Params := Params + ' --isolated-test --port ' + GetParamValue('PORT', '16800');
    if GetParamValue('FAULT', '') <> '' then
      Params := Params + ' --test-fault=' + GetParamValue('FAULT', '');
  end;
  Result := Params + Extra;
end;

function RunManager(const Action, Extra: String; var ExitCode: Integer): Boolean;
var
  Params: String;
begin
  Params := BuildManagerParams(Action, Extra);
  Log('Running Manager: ' + Params);
  Result := Exec(ManagerExe, Params, ExpandConstant('{tmp}'), SW_HIDE, True, ExitCode);
  Log('Manager exit: ' + IntToStr(ExitCode));
end;

procedure RunRollback();
var
  ExitCode: Integer;
begin
  if not FileExists(ManagerExe) then Exit;
  if not RunManager('rollback', '', ExitCode) then
    Log('Rollback execution failed.');
end;

function InitializeSetup(): Boolean;
var
  Release: Cardinal;
begin
  Result := True;
  if not RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full', 'Release', Release) or (Release < 528040) then
  begin
    SuppressibleMsgBox('FastDownload 1.2.1 需要 Windows 10 1903 或更高版本自带的 .NET Framework 4.8。' + #13#10 +
      '请先通过 Windows Update 更新系统，然后重新运行安装程序。', mbError, MB_OK, IDOK);
    Result := False;
  end;
end;

procedure InitializeWizard();
begin
  WizardForm.WelcomeLabel2.Caption :=
    '欢迎安装 FastDownload 1.2.1。' + #13#10#13#10 +
    '安装程序会安装本机下载引擎和自动连接组件，无需管理员权限，也无需单独安装 PowerShell 7。' + #13#10 +
    '支持全新安装、升级和修复；已有下载任务、历史记录、配置和用户文件会保留。' + #13#10#13#10 +
    '点击“下一步”继续。';
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ExitCode: Integer;
  Params: String;
begin
  Result := '';
  NeedsRestart := False;
  BackupBase := GetBackupBase();
  ManagerLog := ExpandConstant('{tmp}\FastDownload-manager.log');
  ExtractTemporaryFile('FastDownload.Manager.exe');
  ManagerExe := ExpandConstant('{tmp}\FastDownload.Manager.exe');
  if not FileExists(ManagerExe) then
  begin
    Result := '安装程序内部组件缺失，无法继续。请重新下载安装包。';
    Exit;
  end;
  Params := BuildManagerParams('prepare', '');
  if (not Exec(ManagerExe, Params, ExpandConstant('{tmp}'), SW_HIDE, True, ExitCode)) or (ExitCode <> 0) then
  begin
    Log('Prepare failed, exit=' + IntToStr(ExitCode));
    Result := '准备安装失败，尚未改动现有 FastDownload。请关闭可能占用文件的程序后重试。';
    Exit;
  end;
  Prepared := True;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Extra: String;
  ExitCode: Integer;
  Ok: Boolean;
begin
  if CurStep = ssPostInstall then
  begin
    if not Prepared then
    begin
      SuppressibleMsgBox('安装状态异常，未完成配置。', mbError, MB_OK, IDOK);
      Abort;
    end;
    Extra := '';
    if WizardIsTaskSelected('startup') then Extra := ' --startup=1' else Extra := ' --startup=0';
    Ok := RunManager('finalize', Extra, ExitCode);
    if (not Ok) or (ExitCode <> 0) then
    begin
      Log('Finalize failed, exit=' + IntToStr(ExitCode) + '; running idempotent rollback.');
      RunRollback();
      RolledBack := True;
      SuppressibleMsgBox('安装未能完成，已自动恢复到安装前的状态。' + #13#10 +
        '已下载的文件不受影响。请重试；如果仍然失败，请重新启动 Windows 后再安装。', mbError, MB_OK, IDOK);
      Abort;
    end;
    Finalized := True;
  end;
end;

procedure DeinitializeSetup();
begin
  if Prepared and (not Finalized) and (not RolledBack) then
  begin
    Log('Setup ended before finalize completed; restoring previous state.');
    RunRollback();
    RolledBack := True;
  end;
end;

function InitializeUninstall(): Boolean;
begin
  RemoveUserData := False;
  if UninstallSilent then
  begin
#ifdef TestBuild
    // Automated isolated test hook only. Production silent uninstall always
    // preserves user data; the interactive uninstaller asks the user.
    RemoveUserData := GetEnv('FASTDOWNLOAD_TEST_REMOVEDATA') = '1';
#endif
  end
  else
  begin
    if MsgBox('是否同时删除 FastDownload 的设置、历史记录和本地缓存？' + #13#10 +
      '选择“否”将保留这些数据；已下载的文件始终不会被删除。', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      RemoveUserData := True;
  end;
  Result := True;
end;

function GetUninstallExtraParams(Param: String): String;
var
  Extra: String;
begin
  Extra := '';
  if RemoveUserData then Extra := Extra + ' --remove-data';
  if IsIsolatedBuild() then Extra := Extra + ' --isolated-test';
  Result := Extra;
end;

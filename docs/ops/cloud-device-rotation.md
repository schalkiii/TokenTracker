# 云端同步设备轮换部署指南（供 QI-SHAO-L 的 AI Agent 执行）

本文件描述如何在 **QI-SHAO-L** 上复刻 Thunderobot 已有的「按本地日期奇偶轮换云端同步设备槽位」部署。
执行前请通读全文；所有命令均按 Windows + PowerShell 7 编写。

## 1. 背景与目标

- TokenTracker 免费 / 已过期档的 Cloud 同步只有一个**活跃设备槽位**
  （`machine_limit=1`），上传额度**按机器槽分别计**：每台设备每天 1 次、UTC 零点重置
  （见 `migrations/20261003120000_cloud-subscriptions.sql`）。轮换争抢的只是「谁活跃」
  这一个槽位，两台设备的当日额度互不挤占。
- 两台机器轮流占用槽位：
  - **偶数日** → `Thunderobot`（machine slot id `ef3e91d5-0440-4305-903d-f1a595e422b6`）
  - **奇数日** → `QI-SHAO-L`（machine slot id `dd8ced79-08cd-4772-8709-1b5aa4b1c235`）
- Thunderobot 上已注册隐藏计划任务 `tokentracker-device-rotate`，每天 00:10 调用仓库脚本 `scripts/rotate-cloud-devices.cjs`。
- 本机目标：做**同样的部署**。脚本是幂等的（先判断目标设备是否已活跃），两台机器同时安装不会冲突；建议把本机执行时间设为 00:20，错开请求。

> 注意：旧的每小时轮换脚本（`cloud-device-rotate.cjs`）已从仓库移除。
> 如果本机此前注册过它的计划任务 `TokenTrackerCloudRotate`，先执行第 3 步的停用命令，避免旧任务继续抢占槽位。

## 2. 前置条件（逐项确认，缺一不可）

1. Node.js ≥ 20：`node -v` 输出 `v20.x` 或更高。
2. 本机 TokenTracker 服务正在运行，且浏览器已登录云账户：
   - `http://127.0.0.1:7681/` 返回 200；
   - `Invoke-RestMethod http://127.0.0.1:7681/api/local-auth` 返回 `token` 字段。
   - 若本机服务不是 7681，记下实际端口，后续命令加 `--server http://127.0.0.1:<端口>`。
3. 仓库 checkout 存在且包含 `scripts/rotate-cloud-devices.cjs` 与 `src/lib/tracker-paths.js`。
   建议路径与 Thunderobot 一致：`D:\workspace\TokenTracker`。
4. 所有 git 写操作（pull/checkout）用 **Windows 侧 git**，不要用 WSL 的 git。

## 3. 获取脚本（若本机仓库还没有）

个人仓库已上传该脚本（上游 `xiufengsun/TokenTracker` 没有）：

```powershell
# 若本机还没配置个人仓库 remote，先添加（已有则跳过）
git remote add personal https://github.com/schalkiii/TokenTracker.git

git fetch personal main

# 只取需要的文件，不切换分支、不影响本机未提交改动
git checkout personal/main -- scripts/rotate-cloud-devices.cjs docs/ops/cloud-device-rotation.md
```

若本机就是 `schalkiii/TokenTracker` 的干净 clone，可直接 `git pull`。

停用旧的小时级轮换任务（存在才执行）：

```powershell
Get-ScheduledTask -TaskName "TokenTrackerCloudRotate" `
  -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false
```

## 4. Dry-run 验证（必须通过）

```powershell
node scripts/rotate-cloud-devices.cjs `
  --parity-even ef3e91d5-0440-4305-903d-f1a595e422b6 `
  --parity-odd  dd8ced79-08cd-4772-8709-1b5aa4b1c235 `
  --dry-run
```

期望：先打印「本地 YYYY-MM-DD（N 号）为奇/偶数日，目标设备: ...」，再打印将暂停/恢复的设备。
`--dry-run` 不会调用任何修改接口，可反复执行。

判定规则摘要：

- 偶数日目标 = Thunderobot；奇数日目标 = QI-SHAO-L；
- 若当前活跃设备已是目标设备 → 输出「无需切换」并退出 0；
- 否则先暂停所有非目标活跃设备（`remove-device` 仅置为 paused，不删除历史数据），再恢复目标设备；
- 恢复失败会自动回滚原设备，避免账号出现「没有活跃设备」。

## 5. 创建隐藏启动器

在 `%USERPROFILE%\.tokentracker\rotate-cloud-devices-hidden.vbs` 写入以下内容（**node 路径必须是绝对路径**，按本机实际安装位置调整）：

```vbs
' TokenTracker cloud device rotation wrapper (hidden, runs daily).
' Even local date -> Thunderobot, odd local date -> QI-SHAO-L.
' Normalizes NODE_OPTIONS separators (the orphan-audit keeper task writes a
' backslash path that node's parser eats) and propagates the node exit code,
' so Task Scheduler reports real failures instead of a swallowed 0.
Option Explicit
Dim sh, env, rc
Set sh = CreateObject("WScript.Shell")
Set env = sh.Environment("PROCESS")
If env.Item("NODE_OPTIONS") <> "" Then
  env.Item("NODE_OPTIONS") = Replace(env.Item("NODE_OPTIONS"), "\", "/")
End If
rc = sh.Run( _
  """C:\CommonTools\scoop\apps\nodejs\current\node.exe"" " & _
  """D:\workspace\TokenTracker\scripts\rotate-cloud-devices.cjs"" " & _
  "--parity-even ef3e91d5-0440-4305-903d-f1a595e422b6 " & _
  "--parity-odd dd8ced79-08cd-4772-8709-1b5aa4b1c235", 0, True)
WScript.Quit rc
```

可用 `where.exe node` 确认绝对路径；若本机服务端口不是 7681，在脚本参数后追加 `--server http://127.0.0.1:<端口>`。

写入方式（避免 PowerShell 重定向生成 UTF-16）：

```powershell
$vbs = Join-Path $env:USERPROFILE ".tokentracker\rotate-cloud-devices-hidden.vbs"
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $vbs) | Out-Null
# 用记事本/编辑器保存为 UTF-8（无 BOM）或 ASCII，内容为上面的 VBS
```

## 6. 注册隐藏计划任务

```powershell
$vbs = Join-Path $env:USERPROFILE ".tokentracker\rotate-cloud-devices-hidden.vbs"
$action = New-ScheduledTaskAction -Execute "C:\Windows\System32\wscript.exe" `
  -Argument ('//B //NoLogo "' + $vbs + '"')
$triggers = @(
  New-ScheduledTaskTrigger -Daily -At "00:20"
  New-ScheduledTaskTrigger -Daily -At "09:00"
)
$settings = New-ScheduledTaskSettingsSet -Hidden -StartWhenAvailable `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal `
  -UserId "$env:USERDOMAIN\$env:USERNAME" `
  -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName "tokentracker-device-rotate" `
  -Action $action -Trigger $triggers -Settings $settings -Principal $principal `
  -Description "TokenTracker cloud device slot rotation by local date parity" -Force
```

说明：

- 必须用 `wscript.exe` + VBS 包裹，直接跑 `.cmd` 或 `.bat` 会弹黑框（任务计划的 `-Hidden` 只隐藏任务，不隐藏窗口）。
- `-LogonType Interactive`：脚本需要通过本机 7681 服务换取登录态，不能放在 Session 0。
- `ExecutionTimeLimit` 预留 10 分钟：轮换后默认触发一次云同步（最长 240s）+ 60s 会话桥接 + 开机等待，5 分钟内跑不完会被强杀；已部署的旧任务重跑本节 `Register-ScheduledTask -Force` 即可覆盖。
- 第二个每日触发器 **09:00**：上传配额按 UTC 零点（本地 08:00）重置，00:20 的首跑可能因前一 UTC 日配额已被占用而被拒（429）；09:00 在重置后重试一次，当天即可补传，不依赖浏览器打开 dashboard。脚本幂等且带文件锁，一天触发两次安全。
- 不需要管理员权限；不要 `Start-Process` 提权。

## 7. 立即执行一次并验证

```powershell
node scripts/rotate-cloud-devices.cjs `
  --parity-even ef3e91d5-0440-4305-903d-f1a595e422b6 `
  --parity-odd  dd8ced79-08cd-4772-8709-1b5aa4b1c235
```

期望输出包含：

```text
本地 YYYY-MM-DD（N 号）为奇/偶数日，目标设备: <设备名>
已暂停设备 <另一台>          # 需要切换时才会出现
已恢复设备 <目标设备>
校验：目标状态=active，活跃设备数=1
云同步完成：uploaded=true pending=false next_allowed_at=...   # 本机为活跃设备时
云同步跳过：本机当前不是活跃设备（cloud_machine_paused）      # 本机被暂停时
```

轮换完成后默认会触发一次本机云上传（`--sync`，可用 `--no-sync` 关闭）：
本机是活跃设备时才会上传；被暂停的机器会打印跳过原因并正常退出，轮换本身不受影响。

再验证计划任务：

```powershell
Get-ScheduledTask -TaskName "tokentracker-device-rotate" | Select-Object TaskName,State
Get-ScheduledTaskInfo -TaskName "tokentracker-device-rotate" | Select-Object NextRunTime,LastTaskResult
```

## 8. 状态、日志与手动操作

- 状态文件：`%USERPROFILE%\.tokentracker\tracker\cloud-device-rotation.json`
- 日志文件：`%USERPROFILE%\.tokentracker\tracker\cloud-device-rotation.log`
- 并发锁：`cloud-device-rotation.json.lock`（正常情况下运行结束即删除）
- 手动 dry-run / 强制切换：直接运行第 4 / 7 节命令
- 只轮换不上传：命令追加 `--no-sync`
- 每台机器都要部署本任务：奇数日由 QI-SHAO-L 上传，偶数日由 Thunderobot 上传；被暂停的机器会跳过上传
- 停用轮换：`Unregister-ScheduledTask -TaskName "tokentracker-device-rotate" -Confirm:$false`
- 恢复设备槽位：dashboard「设置 → 云服务 → 云端设备」里点「恢复 / 暂停」

## 9. 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `无法从本地服务换取 access token` | 未登录云账户，或本机 7681 服务未运行 |
| `cloud_machine_limit` | 还有活跃设备未暂停；仍失败则去云端设备列表处理 |
| `cloud_machine_paused` | 本机被轮换暂停，属正常状态；到目标日自动恢复 |
| `另一个轮换进程正在运行` | 上次运行未结束；等待 5 分钟后重试 |
| 任务 `LastTaskResult` 非 0 | 看日志末行；常见为服务未启动或登录态失效 |
| 月末连续两天同一台设备 | 31→1 同奇偶，属按日期奇偶的已知边界 |
| 日志出现「云同步受限：今日额度已用完」 | 该设备槽当天已上传过，属预期；配额 UTC 零点（本地 08:00）重置，09:00 触发器会自动重试补传 |
| 日志出现「云同步跳过：…」 | 今天轮到另一台设备（`cloud_machine_paused` 等），属预期；若原因是 `auth_rejected` 则本机 dashboard 需重新登录 |
| 日志出现「云同步失败：…」 | 上传失败不回滚已完成的轮换；按日志末行排查，下次轮换会再次补传 |

## 10. 安全边界（必须遵守）

- 只允许调用 `remove-device`（暂停）和 `resume-device`（恢复）；**禁止**删除设备、改数据库或调用管理接口。
- 不把 access token / relay cookie 写入文件、日志或提交到仓库。
- 不改动上游仓库 `xiufengsun/TokenTracker`；个人改动只提交到 `schalkiii/TokenTracker`。
- 部署完成后，把 dry-run 输出、任务状态、首次真实执行日志三项结果回报给用户。

## 11. 验收清单

- [ ] `node -v` ≥ 20
- [ ] 本机 7681 返回 200，`/api/local-auth` 可返回 token
- [ ] dry-run 输出的目标设备与当天日期奇偶一致
- [ ] `tokentracker-device-rotate` 状态 Ready，NextRunTime = 次日 00:20
- [ ] 首次真实执行后：目标设备 active，活跃设备数 = 1
- [ ] 状态文件与日志文件已生成
- [ ] 旧任务 `TokenTrackerCloudRotate` 不存在（或已说明保留原因）

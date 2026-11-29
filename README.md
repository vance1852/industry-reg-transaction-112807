# 相机寄存器语言的事务编译与设备回读

两代工业相机共用一套产线参数表：寄存器里的曝光字段长度不变，旁边的报警状态位却在
w1c（写 1 清除）和 w0c（写 0 清除）之间换代。维护员调曝光时要保住当前报警，
还要应付只接受整字写入、不能无副作用回读的设备。

本项目用 Node.js 24 和少量标准库模块实现：

- **寄存器声明语言**：字宽、字段区间、版本内别名、读写副作用、需要一起生效的参数组；
- **诊断**：区分“同一字段的合法别名”和“别名与实际占用区间重叠”，并给出源声明位置；
- **参数编译**：保住未改字段与保留位，按能力选择掩码写或整字写，显式处理清除位；
- **调参会话**：暂存/提交、回执未到、期间报警、设备回读核对、按最新确证状态重建、
  独立安全操作与交班台账。

fixtures/program.txt 是源声明，fixtures/records.json 是与之对应的现场记录。

## 快速开始

```
node --test                      # 31 个测试（含原读取入口的 4 个）
node tune.mjs doctor             # 解析声明并诊断
node tune.mjs replay             # 按现场记录重放整段时序
node tune.mjs simulate           # 在合成相机上编译、写入、回读
node tune.mjs help               # 全部命令
```

`doctor`、`plan`、`replay`、`simulate` 都可加 `--json`；默认资料目录是 `fixtures`，
也可以传另一个目录或 `--import` 另一代设备的描述文件。

## 交换约定

字段区间按最低位 0 起算，含两个端点。w1c 和 w0c 标记写何值会清除。
observe 表示无副作用的回读。R2-lite 使用 R2 布局。stage 表示暂存，commit 表示组提交。

## 声明语言

```
chip R1 STATUS width 8 { exposure [0..2] rw; alarm [3] w1c; mark [4] read_clear; reserved [5..7] }
chip R2 STATUS width 8 { shutter [0..2] rw alias exposure; alarm [3] w0c; mark [4] read_clear; reserved [5..7] }
chip R2 GAIN width 8 { gain [0..3] rw; reserved [4..7] }
group picture on R2 { shutter; gain }
alias R2 STATUS exposure as shutter
```

- `chip 型号 寄存器 width N { ... }`：一个型号可声明多个寄存器；字段必须按位从低到高写。
- 字段读写词：`rw`、`wo`、`w1c`/`write_clear`、`w0c`、`observe`、`ordinary`。
- 字段副作用词：`read_clear`（读清）、`volatile`、`write_once`。
- `alias` 有两种写法：字段后的 `alias 别名[, 别名]` 表示该字段在本版本里的旧名；
  独立语句 `alias 型号 寄存器 别名 as 原名` 用于版本升级时改名，可放在文件末尾。
- `group 组名 on 型号 { 字段; ... }`：组内参数必须一起生效；只有设备支持
  stage+commit 时才会被编译成可原子落地的计划。
- 名为 `reserved`/`rsvd`/`res` 的字段以及未声明位都按保留位对待，调参工具不会写它们。
- 注释用 `#` 或 `//`。

### 诊断

`diagnose()` 返回带 `severity`、`code`、`site` 的列表：

| 代码 | 含义 |
| --- | --- |
| `I_ALIAS_LEGAL` | 同一字段的合法版本内别名（布局、读取语义一致） |
| `E_ALIAS_CONFLICT` | 别名实际占用了别的字段的区间，或同区间但读取语义不同 |
| `E_OVERLAP` | 同一型号同一寄存器内两个字段区间相交 |
| `W_COORDINATE` | 别名语句的寄存器坐标与型号不符 |

每条都带 `source:line:col`；别名冲突还带 `declaredAt`（原名位置）和
`occupantAt`（实际占位字段位置）。解析错误抛 `RegError`，同样带代码和位置。

## 编译规则

1. 未改字段和保留位从基地快照回填；只有 `--source observe` 的快照能保证读到“写前状态”。
2. 设备支持掩码写时优先只用掩码写被改字段，未改位不会被触碰，因此不需要基地。
3. 整字写时，未改的清除位写“不清除”常量（w1c→0、w0c→1），绝不原样回填读回值，
   因为读回值恰好可能触发清除。
4. 普通读取会清掉 `read_clear` 位；这类位在基地里标记为不可知，整字写入前会被报告为阻塞。
5. 组内参数必须一起生效。设备不支持 stage/commit 时，计划整体阻塞，但会把
   “单个寄存器本身可安全写”的替代方案单列出来，并注明这会放弃组原子性。

## 调参会话与回读

`TuningSession` 的核心判断：

- **暂存被接受 ≠ 已应用**；回执未到（`unknown`）也不等于成功。
- 只有发送之后的回读才能给组定案。组状态分：
  - `pending`：有回执未知/未核对的写入，或提交未发；
  - `await-commit`：字已到位但提交未被确认；
  - `split`：组内一部分已应用、一部分未应用（矛盾，必须人工复核）；
  - `needs-review`：回读与新旧值都对不上；
  - `applied` / `not_applied`：回读与提交都明确。
- 重发不重放旧字。`rebuild()` 只在“回读发生在发送之后、整组确证未应用、
  原子组提交明确 not_applied”时才允许，并用最新观察重新编译。
- 涉及清除位的重建要求该回读是无副作用的 observe；普通读取解释不了这些位。
- 有未定案写入时不允许再排新计划（`E_UNCONFIRMED_WRITE`），必须先回读。
- `independentPlan()` 只编译不登记，用来确认别的设备/寄存器可以安全并行操作。
- `board()` 把“待确认”“本次新参数已应用”“旧参数仍生效”“可安全继续的独立寄存器”
  分开，并附上各自的最后一份确证观察。参数已应用、但回读看到未改位被外部改动
  （例如期间新报警）时，组状态是 `applied-with-drift`，`status().driftGroups` 单列；
  它不阻塞下一组，但会在交班时交代清楚。
- `handover()` / `explainWrite()` 回答每次写入用了哪个型号（R2-lite 会标明复用 R2 布局）
  和哪一份观察，写入、暂存、报警、提交都留在台账里。

## 现场记录重放

`node tune.mjs replay` 按 fixtures/records.json 的顺序执行：

1. 班前 observe（epoch 4）；
2. 编译 `exposure=5, gain=3`，暂存第一个参数成功；
3. epoch 5 报告新报警，第二个参数回执未到；
4. 回读（epoch 6）：两个参数都还是旧值，组为待确认，不能重发；
5. 提交 `picture` 结果为 not_applied；
6. 再回读（epoch 7）：组确证未应用，才允许按最新观察重建；
7. 期间在 R1 上编译 `exposure=2`：掩码写只带曝光位，是独立安全操作；
8. R2-lite 只有整字写 + 普通读取：普通读先清掉 mark，因此 exposure 与整组
   都无法兑现保持条件；报告涉及 mark 和组原子性，并单列可独立写的 GAIN。

## 模块

| 文件 | 职责 |
| --- | --- |
| `src/tokenize.mjs` / `src/parser.mjs` | 词法、语法、诊断、装入另一代描述 |
| `src/registers.mjs` | 型号/寄存器查找、基地快照、字段取值与别名解析 |
| `src/capabilities.mjs` | 设备能力归一与校验 |
| `src/planner.mjs` | 参数编译、保持值组装、阻塞原因与替代方案 |
| `src/session.mjs` | 调参会话、回读核对、组状态、重建、调参台、交班 |
| `src/synthetic.mjs` | 带 w1c/w0c/read_clear 副作用的合成相机 |
| `src/replay.mjs` | 按 records.json 重放现场时序 |
| `tune.mjs` | 命令行入口 |

## 装入另一代设备

```
node tune.mjs doctor --import examples/alt-generation.txt
node tune.mjs plan --import examples/alt-generation.txt --target R3 \
  --set exposure=21,gain=33 --basis STATUS=0,GAIN=0 --caps '{"write":["whole","stage","commit"],"read":["observe"]}'
```

装入是合并而不是覆盖：重名型号、重名寄存器、重复别名会被拒绝（`E_IMPORT_CONFLICT`），
避免装入后悄悄改变现有布局。装入记录保存在 `program.imports`。

## 读取入口

`input.mjs` 仍按原约定读取 manifest.json 与原始字节，`node input.mjs` 打印源声明
大小和记录根字段；`tune.mjs` 复用同样的清单校验逻辑，防止装入未同步的声明。

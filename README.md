# omp-humans

给 [omp](https://github.com/oh-my-pi/omp) 用的 `/behumans` 人设载入扩展：读取一个 UTF-8 人设文件，把内容追加到主会话与子代理每轮请求的 system prompt 末尾，让后续回复按该人设说话，并随会话持久化、在恢复与分支切换时还原。

## 作用

- 执行 `/behumans <人设文件>` 后，扩展读取该 UTF-8 文件（去掉 BOM 与首尾空白），把得到的文本作为最后一个 system prompt 块追加到每轮请求。
- 采用追加（append）模式：omp 默认 system prompt 与其他扩展已添加的块全部保留，人设块放在本扩展 `before_agent_start` 处理器执行时的当前块列表末尾。
- 主会话与子代理都会带人设。子代理通过按进程区分的临时共享状态文件继承主会话当前人设，并且每回合重新读取，因此主会话之后替换或卸载人设，会影响已存在子代理的下一回合。
- 载入内容来自会话条目中的人设全文快照；恢复会话时不会重新读取磁盘文件。修改磁盘上的人设文件后，需要重新执行 `/behumans <人设文件>`。

## 命令

| 命令 | 行为 |
| --- | --- |
| `/behumans <人设文件>` | 载入或替换当前人设。路径相对当前会话 cwd，支持成对单/双引号，以及 `~`、`~/`、`~\` 家目录展开。 |
| `/behumans` | 查看当前人设路径与字符数；未载入时提示用法。 |
| `/behumans --clear`（或 `--off`、`off`） | 卸下人设并写入卸载记录，后续请求恢复 omp 默认 system prompt。 |
| `/behumans --help`（或 `-h`） | 显示用法。 |

- 状态栏 key `behumans` 在人设生效时显示 `人设：<文件名>`，卸载后清空。
- print 模式（`omp -p`）下 UI 通知不显示，但会话条目照常写入；交互模式下通过 `notify` 反馈成功、失败或持久化警告。
- 输入人设文件时提供参数补全：只列出当前目录或已输入目录前缀下的 `.md`、`.markdown`、`.txt` 文件，目录本身与符号链接按真实文件类型过滤，补全值带尾部空格，方便继续输入后续参数。

## 会话行为

- 载入与卸载都会写入一条 custom entry：
  - 载入：`customType: "behumans"`，`data: { version: 1, path, content }`。
  - 卸载：`customType: "behumans"`，`data: { version: 1, path: null }`。
  - custom entry 不进入 LLM 上下文，只用于扩展恢复。
- `session_start`、`session_switch`、`session_branch`、`session_tree` 以及首次主会话 `before_agent_start` 都会从当前分支最新 `behumans` 条目同步人设，并把结果写入共享状态文件（`BEHUMANS_SHARED_STATE_PATH`，默认在系统临时目录下按进程 pid 命名）。共享状态文件只作子代理继承桥接，权威记录始终是会话 custom entry。若未设置 `BEHUMANS_SHARED_STATE` 环境变量，模块加载时会把它设为该路径，供派生的子代理线程或进程继承。
- `/clear` 不会清除人设；需要显式执行 `/behumans --clear` 才会写入卸载记录。`/new`、分支与树切换按目标分支最新条目恢复或清空，目标分支没有 `behumans` 条目时即为无人设。
- 子代理每回合从共享状态文件读取主会话当前人设；子代理自身不决定、也不覆盖主会话人设。子代理的 `session_start` 等事件不会清除主会话状态。
- 人设块追加在本扩展 `before_agent_start` 处理器执行时的当前 system prompt 末尾。由于多个扩展按加载顺序链式处理，若希望人设块尽量靠后，建议把本扩展放在 omp 配置 `extensions` 数组末尾。
- `appendEntry` 写盘失败时保留内存中的人设并发出 `warning` 通知，命令本身不抛错。

## 安装

`extension/package.json` 已按 omp 扩展目录 manifest 约定配置：`"omp": { "extensions": ["./behumans.ts"] }`。入口文件必须命名 `behumans.ts`，不能改成 `index.ts`，因为 omp 用入口模块的 basename 作为扩展标识去重。

### 方式一：单次加载

```powershell
omp -e extension/behumans.ts
```

只想隔离已有扩展时，可用 `--no-extensions` 关闭扩展发现，再显式加载本扩展：

```powershell
omp --no-extensions -e extension/behumans.ts
```

### 方式二：持久加载

编辑 omp 全局配置 `~/.omp/agent/settings.json`（或对应项目/配置档的 `settings.json`），在 `"extensions"` 数组中追加本扩展目录：

```json
{
  "extensions": [
    "<repo>\\extension"
  ]
}
```

保存后重启会话，或执行 `/reload-plugins` 生效。`"extensions"` 数组支持目录路径，本仓库的 `extension/package.json` 会把 `./behumans.ts` 提供给 omp。

## 测试

在仓库根目录运行：

```bash
bun test
```

若 `bun` 不在 PATH 中，可改用 `~/.bun/bin/bun.exe test`。

## 人设文件参考

人设文件可以是完整的人设正文。可参考 [persona-loop](https://github.com/Eas00000n/persona-loop) 提供的人设骨架与示例：

- [assets/persona-template.md](https://github.com/Eas00000n/persona-loop/blob/main/assets/persona-template.md)
- [examples/ali-catcafe/persona.md](https://github.com/Eas00000n/persona-loop/blob/main/examples/ali-catcafe/persona.md)

persona-loop 生成的 `persona.md` 整个文件就是人设正文，可直接作为 `/behumans` 的输入文件。本扩展采用追加模式，不替换 omp 自身的身份句与默认提示。

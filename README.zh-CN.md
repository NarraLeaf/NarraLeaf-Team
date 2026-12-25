<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-transparent.png">
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
  <img alt="NarraLeaf Project" src="https://raw.githubusercontent.com/NarraLeaf/.github/refs/heads/master/doc/banner-md-light.png">
</picture>

<h1 align="center">NarraLeaf Team</h1>

<h4 align="center">面向 NarraLeaf Studio 团队的自托管项目服务器</h4>

<p align="center"><a href="https://www.narraleaf.com/zh/docs/team">文档</a></p>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

NarraLeaf Team 是供使用 NarraLeaf Studio 协作的团队自行部署的项目服务器。一个组织运行一台服务器，部署在自有网络或自行管理的容器中。不提供托管服务，也无需注册账号

Team 保存团队共同处理的项目，签发 Studio 登录所用的身份，并对每一次项目仓库访问做出权限判定。作者通过 Studio 访问 Team，Team 也提供自己的网页控制台，用于项目、审阅、协作与管理。服务器的运营者可以使用该控制台或 `nlteam` 命令，命令可在服务器上的终端中运行，也可在任意已登录该服务器的机器上运行

## 功能

- **项目**：项目是该服务器上的一个仓库，也是服务器注册表中的一行。项目名由 1 至 64 个字母、数字、点、连字符或下划线组成，且必须以字母或数字开头。Studio 可以列出、创建和打开项目；服务器记录每个项目的创建者，并以服务器的记录为准
- **账号与令牌**：每个账号都由运营者创建。Studio 通过 OAuth 与 PKCE 或设备码流程登录，取得令牌，并在每次连接时出示该令牌。停用账号或吊销其令牌后，下一次调用即生效
- **访问判定**：每个项目的成员都有一个角色：所有者、编辑者、审阅者或查看者。编辑者的权限可限定为剧情、角色、资产、界面、本地化或配置。每一次仓库访问都按发起请求的账号进行检查，并记录结果
- **团队文档与版本**：服务器是团队项目当前文档的权威来源。Studio 发送修改意图，Team 使用与 Studio 编辑时相同的内核应用修改并为结果编号，离线期间的工作可在重新连接后重放。任意两个修订都可以比较；恢复某个修订会产生一个新版本
- **协作与制作**：行与资产旁的批注、待办、审阅、批准、资产锁、讨论、通知、构建、分享链接、本地化、词汇表、配音、路线图与 Webhook
- **Web 控制台**：按服务器保存的状态查看项目、文件、版本、批注、审阅、待办与管理事务，支持英文、中文和日文，可在桌面或手机上使用。Web 控制台提供项目、审阅和管理的主要流程
- **管理**：账号、策略、设置、签名密钥、存储、备份、归档与审计记录，都通过 Studio 所用的同一条已认证连接管理，因此运营者在任何登录过的机器上都可以管理服务器
- **单一目录**：服务器拥有的全部内容都位于同一路径下：账号、项目、签名密钥、证书颁发机构与仓库存储。备份该目录即完成服务器备份
- **容器镜像**：`linux/amd64`，版本控制二进制文件已预先解包，首次启动时不下载任何内容

## 文档

- narraleaf.com 上的[运行 Team 服务器](https://www.narraleaf.com/zh/docs/team)
- [部署](docs/operations.md)：端口、证书与全部命令的完整说明
- [安全](docs/security.md)：服务器保护范围与边界
- [架构](docs/architecture.md)与[协议规范](docs/protocol.md)
- [内部实现](docs/internals.md)与[参与贡献](docs/contributing.md)，供开发 Team 本身时参考
- [更新日志](CHANGELOG.md)与[安全策略](SECURITY.md)

## 运行服务器

只需要 Docker：无需检出仓库，无需 Node.js，首次启动时也不下载任何内容。写入以下 `compose.yaml`，并将两处 `team.example.com` 都改为用户访问服务器时使用的名称：

```yaml
services:
  team:
    image: ghcr.io/narraleaf/team:1.2.0
    restart: unless-stopped
    environment:
      NLTEAM_HOSTNAME: team.example.com
    extra_hosts:
      - "team.example.com:127.0.0.1"
    ports:
      - "54080:54080"
      - "41337:41337/tcp"
      - "41337:41337/udp"
    volumes:
      - team:/var/lib/nlteam
volumes:
  team:
```

`extra_hosts` 让容器内的程序能以该名称访问自身；缺少它时，所有仓库调用都会失败

```sh
docker compose up -d
docker compose logs team
```

### 首次设置

1. 在日志中找到 `/console/setup` 一行，其中包含地址与 8 位设置码。设置码每次启动都会更换，创建第一个账号后失效
2. 在浏览器中打开 `https://<主机名>:54080/console/setup`。浏览器会先显示证书警告：Team 默认使用自己签发的证书。请在浏览器的证书详情中选中签发者 `NarraLeaf Team CA`，将其 SHA-256 指纹与 `docker compose exec team nlteam status` 输出的指纹核对，一致后再继续访问
3. 输入设置码，创建管理员账号，再填写团队名称。密码至少十个字符

也可以不使用浏览器，改用命令创建第一个账号：`docker compose exec -T team nlteam init ada < admin-password`。`admin-password` 是只包含该密码的文件，使用后请删除。Team 从标准输入读取密码，因为作为参数传入的密码会出现在进程列表和 shell 历史中

### 之后在哪里操作

| 事项 | 位置 |
| --- | --- |
| 创建账号、重置密码、备份、服务器设置 | 网页控制台的“管理后台” |
| 把已有项目变成团队项目 | 在 Studio 中导出项目，再在网页控制台中“导入项目” |
| 批注、审核、进度、下载试玩版 | 网页控制台 |
| 编辑项目、保存与恢复版本 | Studio |

将登录地址与证书指纹发给每位成员；`docker compose exec team nlteam status` 会输出两者。指纹请通过其所保护的连接以外的渠道发送

本仓库中的 `compose.yaml` 就是同一份文件，其中写明了它支持的全部选项

如果组织已经持有用户所用名称的证书，Team 会直接出示该证书，无需核对指纹。参见[使用已有的证书](docs/operations.md#a-certificate-you-already-hold)

## 不使用容器

在镜像之外安装需要满足三个条件，否则拒绝运行：

- **Node.js 24 或更新版本**：账号存储在 Node 内置的 `node:sqlite` 中，该模块从 24 版起无需额外参数即可使用
- **操作系统自带的 `tar`**：Windows 自 Windows 10 build 17063 起自带，Linux 与 macOS 一直自带
- **64 位 Linux、Windows 或 Apple 芯片**：版本控制服务器只为这些平台发布。其他平台会被明确拒绝，并给出平台名称

软件包尚未发布，因此需要从检出的仓库构建 `nlteam`：

```sh
git clone https://github.com/NarraLeaf/NarraLeaf-Team.git
cd NarraLeaf-Team
npm install && npm run build && npm link
```

版本控制服务器无需单独安装：Team 首次运行时会将其固定的版本下载到当前用户的缓存中

服务器拥有的全部内容都保存在一个目录中，由 `--root` 或 `NLTEAM_ROOT` 指定。每个选项都有对应的环境变量，[部署](docs/operations.md)中列出了全部变量

```sh
nlteam up --root /srv/team --hostname team.example.com
```

`up` 安装、配置并启动版本控制服务器，提供 Studio 登录所用的端点，并持续运行直至被中断。其余命令请在另一个终端中运行

`--hostname` 是用户访问该服务器时使用的名称。它会写入证书、每个令牌的受众，以及服务器引导客户端访问的地址。未指定主机名的服务器签发的令牌只能在服务器本机使用。该选项可以重复指定

```sh
printf '%s' 'the first password' | nlteam init ada --root /srv/team
nlteam status --root /srv/team
```

作者的机器必须能访问两个端口：**54080** 用于登录，**41337** 用于提供项目数据。其余监听端口仅供服务器上的程序之间通信，绑定在回环地址上

## 作者需要的信息

共三项，其余信息由 Studio 向服务器获取：

- **地址**：由主机和端口组成，例如 `nlteam://team.example.com:54080`。`status` 与启动日志在 `sign in` 行中以 `https://` URL 的形式写出该地址，Studio 不接受这种写法
- **账号**：通过 `nlteam user create` 或在 Studio 中创建
- **指纹**：Studio 报告服务器不受信任时核对一次。服务器出示的是组织已持有的证书时，无需核对指纹

```sh
printf '%s' 'their password' | nlteam user create bob --root /srv/team --role authors
nlteam project create harbour --root /srv/team --as ada
```

每个项目的成员都有一个角色（所有者、编辑者、审阅者、查看者）。默认情况下，账号对每个未手动加入的项目都是编辑者；`project.default_access` 可将其收窄为查看者或无权限。不应持有密码的账号改用 `nlteam token mint` 签发令牌；Studio 中的 **改用访问令牌** 选项可用令牌代替用户名

## 命令

| 命令 | 说明 |
| --- | --- |
| `nlteam up` | 安装并运行版本控制服务器，提供登录端点 |
| `nlteam trust` | 输出该服务器的证书颁发机构与指纹，或将其安装到本机 |
| `nlteam init <name>` | 在没有任何账号的服务器上创建第一个账号 |
| `nlteam login <server> <name>` | 登录服务器，使本机可以管理该服务器 |
| `nlteam logout <server>` | 删除某个服务器的令牌及其证书颁发机构 |
| `nlteam user create <name>` | 创建账号 |
| `nlteam user list` | 列出账号 |
| `nlteam user disable \| enable <name>` | 停用账号，或重新启用 |
| `nlteam user revoke-tokens <name>` | 拒绝某账号已持有的全部令牌 |
| `nlteam user grant-admin \| revoke-admin <name>` | 更改账号是否可以管理该服务器 |
| `nlteam token mint <name>` | 为账号签发令牌 |
| `nlteam project create <name>` | 创建仓库并登记 |
| `nlteam project list` | 列出项目 |
| `nlteam settings list \| set <key> <value>` | 查看或更改令牌有效期与该服务器的名称 |
| `nlteam status` | 报告该服务器正在运行的组件及其保存的内容 |
| `nlteam audit` | 读取仓库访问判定记录 |
| `nlteam key list \| rotate` | 查看签名密钥，或改用新密钥签名 |
| `nlteam key retire <kid>` | 停止发布某个密钥，并拒绝该密钥签发的全部令牌 |
| `nlteam backup` | 将存储根目录的备份写入其 `backups/` 目录 |
| `nlteam restore <file>` | 在服务器停止时恢复备份 |

大多数命令接受 `--root <path>`，即服务器存放文件的目录，这要求在服务器所在的机器上使用终端。`login` 是另一种方式：

```sh
printf '%s' 'the password' | nlteam login team.example.com:54080 ada
nlteam user list --server team.example.com:54080
nlteam settings set token.sign_in_lifetime_seconds 7d --server team.example.com:54080
```

`login` 通过 TLS 用密码换取令牌，固定服务器出示的证书颁发机构，输出其指纹供核对，并将两者保存到当前账户的配置目录中。`--fingerprint` 直接指定预期的证书颁发机构，适用于只信任明确指定内容的部署

上述多数其余命令还接受 `--server` 代替 `--root`；`login` 与 `logout` 将服务器地址作为第一个参数。`up`、`init`、`trust`、`backup` 与 `restore` 仅接受 `--root`：这些命令用于恢复服务器，依赖待恢复对象的恢复途径在需要时无法使用。`trust` 供通过命令行管理服务器的机器使用；Studio 不需要它，因为指纹随地址送达，令牌本身也携带一份。`token mint` 在 `--root` 下读取密码，在 `--server` 下不读取密码；描述部署的选项（如 `--service-account`、`--as`、非 `admin` 的 `--role`、`--health-port` 与身份相关选项）在 `--server` 下会被拒绝

`nlteam --help` 输出每个命令的选项。[部署](docs/operations.md)完整介绍了同样的内容

## 开发

检出方式与[不使用容器](#不使用容器)相同

| 命令 | 说明 |
| --- | --- |
| `npm run build` | 将可执行文件与网页控制台打包到 `dist/` |
| `npm run build:console` | 单独构建网页控制台，输出到 `dist/console` |
| `npm run dev` | 源文件变化时重新构建 |
| `npm run lint` | 运行代码检查 |
| `npm run typecheck` | 检查类型，不输出任何文件 |
| `npm test` | 运行一次测试套件 |
| `npm run contract` | 重新生成已发布的协议契约 |

`npm test` 不下载任何内容，也不访问本机以外的任何地址。需要真实版本控制服务器的测试套件默认跳过，除非指定了可以安装服务器的位置。[参与贡献](docs/contributing.md)介绍检查项与改动的形式；[内部实现](docs/internals.md)介绍各部分的工作方式

## 状态

Team 负责监管版本控制服务器、签发身份、保存团队项目的当前文档并使每个打开的 Studio 窗口与之保持同步，对每一次仓库访问做出权限判定，并提供 Studio 与网页控制台在项目、协作与管理方面使用的协议。尚未实现在版本控制服务器的不同固定版本之间升级

## 许可证

MIT，见 [LICENSE](LICENSE)。Epic Games 关于 `loreserver` 与 `lorelib` 的条款与 Team 安装的二进制文件放在一起

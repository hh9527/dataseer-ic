# 发布与运行环境。命令与目录约定见 README.md。
# 端口没有默认值：每条命令都要显式给出，例如 `just run 10924`。

# 消费方负责部署根目录；考官命令由 exam 子模块统一定义。
exam_deploy_root := absolute_path(env_var_or_default("DEPLOY_ROOT", justfile_directory() / ".deploy"))

# 显示可用命令。
default:
    @just --list

# 更新依赖并写回 lockfile（版本统一在 pnpm-workspace.yaml 的 catalog）。
update-deps:
    pnpm install --ignore-scripts

# 构建所有包到发布目录 dist/（不进入版本控制）。
build-dsh-dari:
    #!/usr/bin/env bash
    set -euo pipefail
    command -v pnpm >/dev/null 2>&1 || { printf 'build: 需要 pnpm\n' >&2; exit 1; }
    # 调用方可复用同一版 Telora 的 Host，默认由伞仓构建。
    if [[ -z "${TELORA_HOST_WASM:-}" ]]; then
      just build-host-wasm
      export TELORA_HOST_WASM="$PWD/dist/telora/telora-host.wasm"
    fi
    DARI_REPO="${DARI_REPO:-$PWD/vendors/dari}"
    # 首次构建前补齐依赖：引擎用 npm，插件用 pnpm。
    [ -d "$DARI_REPO/node_modules" ] || npm --prefix "$DARI_REPO" ci --ignore-scripts
    [ -d "$DARI_REPO/packages/dsh/node_modules" ] || pnpm --dir "$DARI_REPO/packages/dsh" install --ignore-scripts
    (cd "$DARI_REPO/packages/dsh" && pnpm run build) || { printf 'build: 插件构建失败（%s）\n' "$DARI_REPO" >&2; exit 1; }
    # dari 制品单独打包，供部署里的 LSP 使用；插件自身不携带 dari 运行时。
    rm -rf "$DARI_REPO/dist/dari"
    node "$DARI_REPO/scripts/package-runtime.mjs" "$DARI_REPO/dist/dari"
    cmp "$TELORA_HOST_WASM" "$DARI_REPO/dist/dari/lib/telora-host.wasm"
    cmp "$TELORA_HOST_WASM" "$DARI_REPO/dist/dsh-plugin-dari/lib/telora-host.wasm"

# 使用与模型编译器相同的 Telora 检出，独立缓存纯运行时构建。
build-host-wasm:
    #!/usr/bin/env bash
    set -euo pipefail
    if [[ -z "${TELORA_HOST_WASM:-}" ]]; then
      just --justfile vendors/telora/justfile build-host-wasm "$PWD/dist/telora"
      export TELORA_HOST_WASM="$PWD/dist/telora/telora-host.wasm"
    fi
    node vendors/dari/scripts/prepare-host.mjs

# 构建 telora 编译器（取自 submodule，保证与 dari 的运行时 ABI 一致）。
telora:
    #!/usr/bin/env bash
    set -euo pipefail
    cargo build --locked --release --package telora --manifest-path vendors/telora/Cargo.toml

# 构建 IC 模型；编译器固定用 submodule 的 release 二进制。
[positional-arguments]
build-model domain="ic": telora
    #!/usr/bin/env bash
    set -euo pipefail
    TELORA_BIN="$PWD/vendors/telora/target/release/telora" \
      just --justfile "$PWD/vendors/lab-ontology/justfile" build "$1"
    ls -l "$PWD/vendors/lab-ontology/dist/ontology_$1.wasm"

# 构建并安装端口独立的部署，刷新由 run.sh 管理的服务。
[positional-arguments]
deploy deploy_port model="" data="":
    #!/usr/bin/env bash
    set -euo pipefail
    DEPLOY_PORT="$1"
    # 模型默认用伞内构建的产物：它由 vendors/telora 的稳定切片编译，ABI 与插件一致。
    MODEL="$2"; DATAFILE="$3"; DOMAIN="${DARI_DOMAIN:-ic}"
    [[ "$DEPLOY_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && (( DEPLOY_PORT <= 65535 )) || { printf 'deploy: port 必须是 1..65535 的整数\n' >&2; exit 1; }
    # 部署产物属于使用方项目：默认放在调用者当前目录的 .deploy 下，可用 DEPLOY_ROOT 指定。
    DEPLOY_ROOT="${DEPLOY_ROOT:-$PWD/.deploy}"
    DEPLOY_DIR="$DEPLOY_ROOT/$DEPLOY_PORT/dsh"
    if [[ -n "$MODEL" && -z "${DARI_DOMAIN:-}" && "${MODEL##*/}" =~ ^ontology_([A-Za-z_][A-Za-z0-9_]*)\.wasm$ ]]; then
      DOMAIN="${BASH_REMATCH[1]}"
    fi
    [[ "$DOMAIN" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { echo "deploy: 无效的领域名 $DOMAIN" >&2; exit 1; }
    if [[ -z "$MODEL" ]]; then
      if [[ "$DOMAIN" == ic ]]; then
        just build-composition
        MODEL="$PWD/dist/dari_ic.wasm"
      else
        just build-model "$DOMAIN"
        MODEL="$PWD/vendors/lab-ontology/dist/ontology_$DOMAIN.wasm"
      fi
    fi
    [[ -f "$MODEL" ]] || { printf 'deploy: 找不到模型 %s，请先运行 just build-model\n' "$MODEL" >&2; exit 1; }
    if [[ -z "$DATAFILE" ]]; then
      DATAFILE="$DEPLOY_DIR/db.sqlite"
      if [[ ! -e "$DATAFILE" ]]; then
        just generate-data "$DEPLOY_PORT"
      fi
    fi
    [[ -f "$DATAFILE" ]] || { printf 'deploy: 找不到数据库 %s，请为该端口生成数据\n' "$DATAFILE" >&2; exit 1; }
    just build-dsh-dari
    mkdir -p "$DEPLOY_DIR"
    node --input-type=module - "$DEPLOY_DIR" "$MODEL" "$DATAFILE" "$DOMAIN" <<'JS'
    import { constants, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    import { join, parse, resolve } from 'node:path';

    const [directory, model, source, domain] = process.argv.slice(2);
    const staging = mkdtempSync(join(directory, '.data-'));
    try {
      const copy = join(staging, 'db.sqlite');
      const needsCopy = resolve(source) !== resolve(directory, 'db.sqlite');
      if (needsCopy) copyFileSync(source, copy);
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(needsCopy ? copy : source)) digest.update(chunk);
      const sha256 = digest.digest('hex');
      const metadata = JSON.parse(readFileSync(source + '.json', 'utf8'));
      if (metadata.sha256 !== sha256 || !Number.isFinite(Date.parse(metadata.anchor_utc))) {
        throw Error('数据库摘要或截至时刻不匹配：' + source);
      }
      const workspace = join(directory, 'demo-ws');
      const examWorkspace = resolve(directory, "../exam_ws");
      mkdirSync(workspace, { recursive: true });
      mkdirSync(examWorkspace, { recursive: true });
      const config = { version: 1, domain, model: resolve(directory, `ontology_${domain}.wasm`), dataFile: resolve(directory, 'db.sqlite') };
      writeFileSync(join(staging, 'db.sqlite.json'), JSON.stringify(metadata, null, 2) + '\n');
      copyFileSync(model, join(staging, 'model.wasm'));
      const sourceModel = parse(model);
      const defaults = join(sourceModel.dir, sourceModel.name, 'domain-defaults.md');
      const stagedDefaults = join(staging, 'domain-defaults.md');
      if (existsSync(defaults)) copyFileSync(defaults, stagedDefaults);
      const configText = JSON.stringify(config, null, 2) + '\n';
      writeFileSync(join(staging, 'dari.json'), configText);
      writeFileSync(join(staging, 'exam-dari.json'), configText);
      if (needsCopy) {
        renameSync(copy, config.dataFile);
        renameSync(join(staging, 'db.sqlite.json'), config.dataFile + '.json');
      }
      renameSync(join(staging, 'model.wasm'), config.model);
      const overrideDir = join(directory, `ontology_${domain}`);
      const installedDefaults = join(overrideDir, 'domain-defaults.md');
      if (existsSync(stagedDefaults) && !existsSync(installedDefaults)) {
        mkdirSync(overrideDir, { recursive: true });
        copyFileSync(stagedDefaults, installedDefaults, constants.COPYFILE_EXCL);
      }
      renameSync(join(staging, 'dari.json'), join(workspace, 'dari.json'));
      renameSync(join(staging, 'exam-dari.json'), join(examWorkspace, 'dari.json'));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    JS
    just install-profile "$DEPLOY_PORT"
    touch "$DEPLOY_DIR/.ctrl"

# 安装已构建的发布目录到完整 Web profile，包含主 Agent 文件工具。
# 端口必须显式给出：just install-profile 10924
[positional-arguments]
install-profile deploy_port role="candidate":
    #!/usr/bin/env bash
    set -euo pipefail
    DEPLOY_PORT="$1"
    [[ "$DEPLOY_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && (( DEPLOY_PORT <= 65535 )) || { printf 'install-profile: port 必须是 1..65535 的整数\n' >&2; exit 1; }
    DEPLOY_ROOT="${DEPLOY_ROOT:-$PWD/.deploy}"
    ROLE="$2"
    case "$ROLE" in
      candidate) ;;
      exam) DEPLOY_ROOT="$DEPLOY_ROOT/exam" ;;
      *) printf 'install-profile: role 须为 candidate 或 exam\n' >&2; exit 1 ;;
    esac
    export INSTALL_PORT="$DEPLOY_PORT"
    export DSH_PROFILE="${DSH_PROFILE:-web}"
    export DSH_HOME="$DEPLOY_ROOT/$DEPLOY_PORT/dsh"
    export DEPLOY_WORKSPACE="$DSH_HOME/demo-ws"
    REPO_DIR="$PWD"
    PACKAGE='@local/dsh-plugin-dari'
    PACKAGE_DIR="$DSH_HOME/packages/dsh-plugin-dari"
    PATCH_ID='preset-dari'
    PROFILE="$DSH_PROFILE"
    DSH_HOME_DIR="$DSH_HOME"
    fail() { printf 'install-profile: %s\n' "$*" >&2; exit 1; }
    say() { printf 'install-profile: %s\n' "$*"; }
    [[ "$PROFILE" =~ ^[a-zA-Z0-9_-]+$ ]] || fail 'profile 只能包含字母、数字、下划线与连字符'
    mkdir -p "$DEPLOY_WORKSPACE"
    [ "$PROFILE" != 'desktop' ] || fail 'desktop profile 由 DeepSeek Harness Desktop 自己初始化，先打开它一次并完全退出，再用 dsh plugin 管理'

    PROFILE_DIR="$DSH_HOME_DIR/profiles/$PROFILE"
    MANIFEST="$PROFILE_DIR/package.json"
    PATCH_FILE="$PROFILE_DIR/cordis.patch.yml"

    command -v node >/dev/null 2>&1 || fail '需要 node（dsh 也依赖它）'
    command -v watchexec >/dev/null 2>&1 || fail '启动器需要 watchexec'

    # 用数组而不是字符串：路径里有空格时字符串会被拆开。
    if [ -n "${DSH_CMD:-}" ]; then
      read -r -a DSH_ARR <<< "$DSH_CMD"
      [ "${#DSH_ARR[@]}" -gt 0 ] || fail "DSH_CMD 是空的：$DSH_CMD"
    elif command -v dsh >/dev/null 2>&1; then
      DSH_ARR=(dsh)
    elif command -v pnpm >/dev/null 2>&1; then
      DSH_ARR=(pnpm dlx -y
        --allow-build @deepseek-ai/dsh-subprocess-local
        --allow-build @google/genai
        --allow-build koffi
        --allow-build node-pty
        --allow-build protobufjs
        @deepseek-ai/dsh)
    else
      fail 'PATH 里既没有 dsh 也没有 pnpm：装一个，或用 DSH_CMD 给出调用方式（例如 DSH_CMD="pnpm dlx @deepseek-ai/dsh"）'
    fi
    say "用 ${DSH_ARR[*]} 调用 dsh"

    # 发布目录由 just build-dsh-dari 生成；安装只负责复制与接线。
    DARI_REPO="${DARI_REPO:-$REPO_DIR/vendors/dari}"
    DIST_DIR="$DARI_REPO/dist"
    if [ "$ROLE" = exam ]; then
      PACKAGE='@local/dsh-plugin-exam'
      PACKAGE_DIR="$DIST_DIR/dsh-plugin-exam"
      [ -f "$PACKAGE_DIR/package.json" ] || fail '缺少考官插件，先运行 just build-dsh-dari'
    else
      [ -f "$DIST_DIR/dsh-plugin-dari/package.json" ] || fail "缺少发布目录 $DIST_DIR/dsh-plugin-dari，先运行 just build-dsh-dari"
      [ -f "$DIST_DIR/dsh-plugin-dari-client/package.json" ] || fail "缺少发布目录 $DIST_DIR/dsh-plugin-dari-client，先运行 just build-dsh-dari"
      CLIENT_PACKAGE='@local/dsh-plugin-dari-client'
      PRESET_PACKAGE='@local/dsh-preset-dari'
      CLIENT_DIR="$DSH_HOME/packages/dsh-plugin-dari-client"
      PRESET_DIR="$DSH_HOME/packages/dsh-preset-dari"
      rm -rf "$PACKAGE_DIR" "$CLIENT_DIR"
      mkdir -p "$DSH_HOME/packages"
      rm -rf "$PACKAGE_DIR"
      cp -R "$DIST_DIR/dsh-plugin-dari" "$PACKAGE_DIR"
      rm -rf "$DSH_HOME/dari"
      cp -R "$DIST_DIR/dari" "$DSH_HOME/dari"
      cp -R "$DIST_DIR/dsh-plugin-dari-client" "$CLIENT_DIR"
      rm -rf "$PRESET_DIR"
      cp -R "$DARI_REPO/packages/dsh/dsh-preset-dari" "$PRESET_DIR"

    fi

    # ── 1b. runtime：锁定 dsh 及其依赖版本 ──────────────────────────────────────
    # runtime/pnpm-lock.yaml 固定全部解析结果。
    rm -rf "$DSH_HOME_DIR/runtime"
    mkdir -p "$DSH_HOME_DIR/runtime"
    cp "$REPO_DIR/runtime/package.json" "$REPO_DIR/runtime/pnpm-lock.yaml" "$REPO_DIR/runtime/pnpm-workspace.yaml" "$DSH_HOME_DIR/runtime/"
    say "安装 runtime 依赖（frozen lockfile）"
    ( cd "$DSH_HOME_DIR/runtime" && pnpm install --frozen-lockfile --reporter=append-only ) || fail "runtime 依赖安装失败"
    # 显式给出 DSH_CMD 时保留调用方指定的命令（测试与特殊环境），否则用锁定版本。
    if [ -z "${DSH_CMD:-}" ]; then
      DSH_ARR=("$DSH_HOME_DIR/runtime/node_modules/.bin/dsh")
      [ -x "${DSH_ARR[0]}" ] || fail "runtime 里没有 dsh 可执行文件"
    fi

    # ── 2. profile ───────────────────────────────────────────────────────────────
    if [ ! -f "$MANIFEST" ]; then
      say "初始化 profile ${PROFILE}（${PROFILE_DIR}）"
      DSH_HOME="$DSH_HOME_DIR" "${DSH_ARR[@]}" plugin --profile "$PROFILE" install \
        || fail "初始化 profile $PROFILE 失败"
    fi
    [ -f "$MANIFEST" ] || fail "没有 profile 清单 $MANIFEST"
    [ -f "$PATCH_FILE" ] || : > "$PATCH_FILE"
    # 模板里的 [] 是空占位；一旦要追加条目就必须去掉，否则 [] 与列表并存是非法 YAML。
    if [ "$ROLE" = candidate ] && grep -qxE '^[[:space:]]*\[\][[:space:]]*$' "$PATCH_FILE"; then
      tmp="$(mktemp "${PATCH_FILE}.XXXXXX")"
      grep -vxE '^[[:space:]]*\[\][[:space:]]*$' "$PATCH_FILE" > "$tmp" || true
      cat "$tmp" > "$PATCH_FILE"; rm -f "$tmp"
    fi

    MANIFEST="$MANIFEST" PACKAGE="$PACKAGE" PACKAGE_DIR="$PACKAGE_DIR" CLIENT_PACKAGE="${CLIENT_PACKAGE:-}" CLIENT_DIR="${CLIENT_DIR:-}" PRESET_PACKAGE="${PRESET_PACKAGE:-}" PRESET_DIR="${PRESET_DIR:-}" ROLE="$ROLE" node --input-type=module <<'JS'
    import {readFileSync, writeFileSync} from 'node:fs';
    const {MANIFEST: file, PACKAGE, PACKAGE_DIR, CLIENT_PACKAGE, CLIENT_DIR, PRESET_PACKAGE, PRESET_DIR, ROLE} = process.env;
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    const profile = manifest.dsh?.profile ?? {};
    const plugins = ROLE === 'exam'
      ? [[PACKAGE, PACKAGE_DIR]]
      : [[PACKAGE, PACKAGE_DIR], [CLIENT_PACKAGE, CLIENT_DIR], [PRESET_PACKAGE, PRESET_DIR]];
    const bundles = new Set(ROLE === 'candidate' ? ['@deepseek-ai/dsh-base'] : profile.bundles ?? []);
    bundles.add('@deepseek-ai/dsh-web-app');
    for (const [name, directory] of plugins) {
      (manifest.dependencies ??= {})[name] = 'link:' + directory;
      if (ROLE === 'exam' || name !== PACKAGE) bundles.add(name);
    }
    manifest.dsh = {...manifest.dsh, profile: {...profile, bundles: [...bundles]}};
    writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', {mode: 0o600});
    JS

    if [ "$ROLE" = candidate ]; then
      node --input-type=module - "$PATCH_FILE" "$REPO_DIR/runtime/candidate-profile.patch.yml" <<'JS'
    import {readFileSync, writeFileSync} from 'node:fs';
    const [file, policy] = process.argv.slice(2);
    const begin = '# BEGIN dataseer-ic candidate profile';
    const end = '# END dataseer-ic candidate profile';
    const existing = readFileSync(file, 'utf8');
    const kept = existing.replace(/(?:^|\n)# BEGIN dataseer-ic candidate profile\n[\s\S]*?^# END dataseer-ic candidate profile(?:\n|$)/m, '\n').trimEnd();
    const managed = readFileSync(policy, 'utf8').trimEnd();
    writeFileSync(file, [kept, [begin, managed, end].join('\n')].filter(Boolean).join('\n\n') + '\n');
    JS
    fi

    # ── 9. 清理旧版 llm-deepseek MALFORMED_RESPONSE 重试覆写 ───────────────────
    # 0.3.0-rc.4 已将工具入参非法 JSON 拆为 INVALID_TOOL_ARGUMENTS 并默认重试；
    # 仅移除旧 install-profile 自动写入的精确块，避免覆盖官方默认重试策略。
    node --input-type=module - "$PATCH_FILE" <<'JS'
    import {readFileSync, writeFileSync} from 'node:fs';
    const file = process.argv[2];
    const existing = readFileSync(file, 'utf8');
    const legacy = /(?:^|\n)(?:# 模型流式工具入参损坏时按有界重试恢复，避免整轮作废；其余重试条件沿用默认。[ \t]*\n)?- id: llm-deepseek[ \t]*\n  config:[ \t]*\n    retryPolicy:[ \t]*\n      mode: normal[ \t]*\n      retryableCodes:[ \t]*\n        - EMPTY_RESPONSE[ \t]*\n        - RATE_LIMIT[ \t]*\n        - SERVER[ \t]*\n        - TIMEOUT[ \t]*\n        - TRANSPORT[ \t]*\n        - MALFORMED_RESPONSE[ \t]*(?=\n|$)/g;
    let cleaned = existing.replace(legacy, '\n');
    if (cleaned !== existing) {
      console.log('install-profile: 已移除旧版 llm-deepseek MALFORMED_RESPONSE 重试覆写');
    }
    if (cleaned.split('\n').every(line => /^\s*(?:#.*)?$/.test(line))) {
      cleaned += (cleaned && !cleaned.endsWith('\n') ? '\n' : '') + '[]\n';
    }
    if (cleaned !== existing) writeFileSync(file, cleaned);
    JS

    say "安装 profile $PROFILE 的依赖"
    DSH_HOME="$DSH_HOME_DIR" "${DSH_ARR[@]}" plugin --profile "$PROFILE" install \
      || fail "profile $PROFILE 的依赖安装失败"
    [ -f "$PROFILE_DIR/node_modules/$PACKAGE/package.json" ] || fail '插件链接未就位'
    if [ "$ROLE" = candidate ]; then
      [ -f "$PROFILE_DIR/node_modules/$CLIENT_PACKAGE/package.json" ] || fail '客户端包链接未就位'
    fi

    if [ "$ROLE" = candidate ]; then say "profile $PROFILE 已注册 preset $PATCH_ID"; fi
    say "  profile 目录：$PROFILE_DIR"
    say "  插件链接：$PROFILE_DIR/node_modules/$PACKAGE -> $PACKAGE_DIR"

    # 启动脚本直接运行；justfile 为同一组脚本提供便捷入口。
    WORKSPACE="$DEPLOY_WORKSPACE" PORT="$INSTALL_PORT" node --input-type=module - "${DSH_ARR[@]}" "$PROFILE" <<'JS'
    import {writeFileSync,chmodSync,existsSync} from 'node:fs';
    import {join} from 'node:path';
    const quote=value=>"'"+value.replaceAll("'", "'\\''")+"'";
    const command=process.argv.slice(2).map(quote).join(' ');
    const home=process.env.DSH_HOME;
    const runtime=join(home,'justfile');
    const direct=join(home,'run-dsh.sh');
    const watched=join(home,'run.sh');
    const dshBin=join(home,'runtime/node_modules/.bin/dsh');
    const launcher=process.env.DSH_CMD ? command : quote(dshBin)+' web';
    writeFileSync(direct,
      '#!/usr/bin/env bash\nset -euo pipefail\nexport DSH_HOME='+quote(home)+
      '\ncd -- '+quote(process.env.WORKSPACE)+
      '\nexec '+launcher+' --port '+quote(process.env.PORT)+' "$@"\n');
    writeFileSync(watched,
      '#!/usr/bin/env bash\nset -euo pipefail\nexport DSH_HOME='+quote(home)+
      '\nCTRL_FILE="$DSH_HOME/.ctrl"\n'+
      'test -e "$CTRL_FILE" || touch "$CTRL_FILE"\n'+
      'exec watchexec --restart --ignore-nothing --shell=none -w "$CTRL_FILE" -- '+quote(direct)+' "$@"\n');
    chmodSync(direct,0o755);chmodSync(watched,0o755);
    const control=join(home,'.ctrl');
    if(!existsSync(control))writeFileSync(control,'');
    writeFileSync(runtime,
      'default:\n    @just --list\n\n[positional-arguments]\nrun-dsh *args:\n    @'+quote(direct)+' "$@"\n\n'+
      '[positional-arguments]\nrun *args:\n    @'+quote(watched)+' "$@"\n');
    JS
    say "启动：$DSH_HOME_DIR/run.sh（端口 ${INSTALL_PORT}，工作区 ${DEPLOY_WORKSPACE}）"

test-composition model="dist/dari_ic.wasm": build-host-wasm
    node vendors/dari/tests/v4-integration.ts {{quote(model)}}

# 隔离核验安装和启动，不构建真实插件、不启动服务。
test-install:
    node --test tests/install-profile.test.mjs

# ── 运行 ────────────────────────────────────────────────────────────────────────
[positional-arguments]
run deploy_port:
    #!/usr/bin/env bash
    set -euo pipefail
    D={{quote(exam_deploy_root)}}/"$1/dsh"
    "$D/run.sh" 2>&1 | tee >(node "$PWD/scripts/capture-token.mjs" "$D/token")

# 安装并前台运行独立的考官 DSH。
[positional-arguments]
run-exam port:
    #!/usr/bin/env bash
    set -euo pipefail
    [[ "$1" =~ ^[1-9][0-9]{0,4}$ ]] && (( $1 <= 65535 )) || { printf 'run-exam: port 必须是 1..65535 的整数\n' >&2; exit 1; }
    just build-dsh-dari
    just install-profile "$1" exam
    D={{quote(exam_deploy_root)}}/"exam/$1/dsh"
    "$D/run.sh" 2>&1 | tee >(node "$PWD/scripts/capture-token.mjs" "$D/token")

# IC 测评数据由 exam submodule 生成，结构来自选定模型版本的 JSON 契约。
[positional-arguments]
generate-data port *args:
    #!/usr/bin/env bash
    set -euo pipefail
    port="$1"
    shift
    [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] && (( port <= 65535 )) || { printf 'generate-data: port 必须是 1..65535 的整数\n' >&2; exit 1; }
    DATA_DIR={{quote(exam_deploy_root)}}/"$port"/dsh
    mkdir -p "$DATA_DIR"
    staging=$(mktemp -d "$DATA_DIR/.generate-XXXXXXXX")
    trap 'rm -rf -- "$staging"' EXIT
    just --justfile "$PWD/exam/justfile" generate "$staging/generated" "$PWD/vendors/lab-ontology/model_ic/data/generation-contract.json" "$PWD/vendors/lab-ontology/model_ic/data/source_catalog.json" "$@"
    node --input-type=module - "$staging/generated" <<'JS'
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const directory = process.argv[2];
    const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
    const metadata = { anchor_utc: manifest.window.endExclusive, sha256: manifest.database.sha256 };
    writeFileSync(join(directory, 'db.sqlite.json'), JSON.stringify(metadata, null, 2) + '\n');
    JS
    mv -f -- "$staging/generated/icloud.sqlite" "$DATA_DIR/db.sqlite"
    mv -f -- "$staging/generated/db.sqlite.json" "$DATA_DIR/db.sqlite.json"
    printf '%s\n' "$DATA_DIR/db.sqlite" "$DATA_DIR/db.sqlite.json"

# 前台考官，参数是考生 DSH 的端口。触碰 .ctrl 可重启。
[positional-arguments]
exam-service port:
    #!/usr/bin/env bash
    set -euo pipefail
    [[ "$1" =~ ^[1-9][0-9]{0,4}$ ]] && (( $1 <= 65535 )) || exit 2
    umask 077
    deployment={{quote(exam_deploy_root)}}/"$1"
    mkdir -p "$deployment/exam-service"
    cd "$deployment/exam-service"
    exec 9>service.lock
    flock -n 9 || { echo '考官服务已启动' >&2; exit 1; }
    touch .ctrl
    exec watchexec --restart --ignore-nothing --shell=none -w .ctrl -- node --experimental-strip-types {{quote(justfile_directory())}}/scripts/exam-service.mjs "$deployment"

# 向独立考官发送命令。
[positional-arguments]
exam port *args:
    @node scripts/exam.mjs {{quote(exam_deploy_root)}} "$@"

# 用隔离的模拟 DSH 验收独立考官。
test-exam-service:
    @node tests/exam-service.mjs

# 逐题检查参考答案，在同一份只读数据上比较 SQLite 和 UQL 参考执行结果。输出包含 SQL、参数及数据。
[positional-arguments]
test-reference-sql port output pattern='.' model='dist/dari_ic.wasm': build-host-wasm
    node tests/reference-sql.mjs "$4" {{quote(exam_deploy_root)}}/"$1"/dsh/db.sqlite "$2" "$3"

[positional-arguments]
test-frontend-execution port model='dist/dari_ic.wasm': build-host-wasm
    node tests/frontend-execution.mjs "$2" {{quote(exam_deploy_root)}}/"$1"/dsh/db.sqlite

[positional-arguments]
test-optional-time-row port model='dist/dari_ic.wasm': build-host-wasm
    node tests/optional-time-row.mjs "$2" {{quote(exam_deploy_root)}}/"$1"/dsh/db.sqlite

[positional-arguments]
test-dari-js port model='dist/dari_ic.wasm': build-host-wasm
    node tests/dari-js.mjs "$2" {{quote(exam_deploy_root)}}/"$1"/dsh/db.sqlite

[positional-arguments]
test-frontend-sql port output pattern='.' model='dist/dari_ic.wasm': build-host-wasm
    node tests/reference-sql.mjs "$4" {{quote(exam_deploy_root)}}/"$1"/dsh/db.sqlite "$2" "$3"

# 逐题核对两次全卷执行的渲染、分页请求、绑定和有序行集。
[positional-arguments]
test-reference-pages before after:
    node tests/reference-pages.mjs "$1" "$2"

# 在 test-frontend-sql 全量输出目录核对模板与模拟内联长度。
[positional-arguments]
test-uql-length output expected_queries='498':
    node tests/uql-length.test.mjs
    node tests/uql-length.mjs "$1" "$2"

[positional-arguments]
test-external-uql port output executor pattern='.' model='dist/dari_ic.wasm': build-host-wasm
    node tests/reference-sql.mjs "$5" {{quote(exam_deploy_root)}}/"$1"/dsh/db.sqlite "$2" "$4" external "$3"

# Compile the grammar separately. Only the generated tables and CST views ship.
[positional-arguments]
generate-dari-syntax output: telora
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p dist
    stage=$(mktemp -d dist/.grammar-XXXXXXXX)
    trap 'rm -rf "$stage"' EXIT
    cp -R vendors/dari/grammar "$stage/dari_grammar"
    echo '{"version":1,"members":["dari_grammar"],"runtime":{"requestFuel":100000,"memoryLimit":256}}' > "$stage/telora-config.json"
    compiler=vendors/telora/target/release/telora
    "$compiler" -C "$stage" lock
    echo '{"method":"grammar","input":null}' | "$compiler" -C "$stage/dari_grammar" run @src/lib > "$stage/bindings.json"
    node -e 'const fs=require("node:fs"); const source=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); fs.writeFileSync(process.argv[2],source)' "$stage/bindings.json" "$1"

# 隔离编译组合服务，不覆盖当前部署或独立模型。
build-composition: build-host-wasm
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p dist
    stage=$(mktemp -d dist/.composition-XXXXXXXX)
    trap 'rm -rf "$stage"' EXIT
    for crate in ontology_meta ontology model_ic; do
      cp -R "vendors/lab-ontology/$crate" "$stage/$crate"
    done
    cp -R vendors/dari/telora "$stage/dari"
    just generate-dari-syntax "$stage/dari/src/syntax.telora"
    cp -R composition "$stage/dari_ic"
    node -e 'const {runtime}=require("./vendors/lab-ontology/telora-config.json"); console.log(JSON.stringify({version:1,members:["ontology_meta","ontology","model_ic","dari","dari_ic"],runtime}))' > "$stage/telora-config.json"
    vendors/telora/target/release/telora -C "$stage" lock
    vendors/telora/target/release/telora -C "$stage/dari_ic" build dari_ic -o "$stage/dari_ic.wasm"
    if [[ -f "$stage/model_ic/domain-defaults.md" ]]; then
      mkdir -p dist/dari_ic
      mv "$stage/model_ic/domain-defaults.md" dist/dari_ic/domain-defaults.md
    else
      rm -f dist/dari_ic/domain-defaults.md
    fi
    mv "$stage/dari_ic.wasm" dist/dari_ic.wasm

[positional-arguments]
test-model-proof filter='surface_rows': telora
    vendors/telora/target/release/telora --with-memory-limit 1024 --request-fuel 100000 -C vendors/lab-ontology/model_ic test "$1"

test-frontend model='dist/dari_ic.wasm': build-host-wasm
    node tests/frontend.mjs {{quote(model)}}

test-dari-types:
    npm --prefix vendors/dari run typecheck
    pnpm --dir vendors/dari/packages/dsh/dsh-plugin-dari run typecheck

[positional-arguments]
test-dari-workers port model='dist/dari_ic.wasm':
    node vendors/dari/packages/dsh/dsh-plugin-dari/tests/dari-runtime-test.ts {{quote(absolute_path(model))}}
    node tests/dari-workers.mjs {{quote(absolute_path(model))}} {{quote(exam_deploy_root)}}/"$1"/dsh/db.sqlite

test-dari-delivery output bundle='vendors/dari/dist/dsh-plugin-dari-client/lib/client.js':
    node tests/dari-delivery.mjs {{quote(output)}} {{quote(bundle)}}

test-dari-client:
    node vendors/dari/packages/dsh/dsh-plugin-dari-client/tests/client-test.mjs

test-dari-hydration model='dist/dari_ic.wasm': build-host-wasm
    node vendors/dari/packages/dsh/dsh-plugin-dari/tests/web-hydration-test.ts {{quote(absolute_path(model))}}

test-dari-core model='dist/dari_ic.wasm': build-host-wasm
    #!/usr/bin/env bash
    set -euo pipefail
    export TELORA_HOST_WASM="${TELORA_HOST_WASM:-$PWD/dist/telora/telora-host.wasm}"
    npm --prefix vendors/dari run build
    npm --prefix vendors/dari test -- {{quote(absolute_path(model))}}

test-dari-overview model='dist/dari_ic.wasm': build-host-wasm
    node vendors/dari/tests/viewport-overview-test.ts {{quote(model)}}

benchmark-frontend model='dist/dari_ic.wasm' mode='compile': build-host-wasm
    node tests/frontend-benchmark.mjs {{quote(model)}} {{quote(mode)}}

[positional-arguments]
test-deployed-compiler port:
    #!/usr/bin/env bash
    set -euo pipefail
    dir={{quote(exam_deploy_root)}}/"$1"/dsh
    node tests/dari-workers.mjs "$dir/ontology_ic.wasm" "$dir/db.sqlite" "$dir/packages/dsh-plugin-dari/lib/index.mjs"

[positional-arguments]
test-membership port model='dist/dari_ic.wasm': build-host-wasm
    node tests/membership.mjs "$2" {{quote(exam_deploy_root)}}/"$1"/dsh/db.sqlite

[positional-arguments]
test-feature-relations port model='dist/dari_ic.wasm': build-host-wasm
    node tests/feature-relations.mjs "$2" {{quote(exam_deploy_root)}}/"$1"/dsh/db.sqlite

# 直接验证算子组合、证据传递和连接基数。
test-operator-contract: telora
    vendors/telora/target/release/telora --with-memory-limit 1024 --request-fuel 100000 -C vendors/lab-ontology/ontology test operator_contract
    vendors/telora/target/release/telora --with-memory-limit 1024 --request-fuel 100000 -C vendors/lab-ontology/ontology test plan_summary
    vendors/telora/target/release/telora --with-memory-limit 1024 --request-fuel 100000 -C vendors/lab-ontology/ontology test audit_soundness
    vendors/telora/target/release/telora --with-memory-limit 1024 --request-fuel 100000 -C vendors/lab-ontology/ontology test relational_proofs
    vendors/telora/target/release/telora --with-memory-limit 1024 --request-fuel 100000 -C vendors/lab-ontology/ontology test union_order_identity
    vendors/telora/target/release/telora --with-memory-limit 1024 --request-fuel 100000 -C vendors/lab-ontology/ontology test complete_references

[positional-arguments]
test-feature-operators port model='dist/dari_ic.wasm': test-operator-contract build-host-wasm
    #!/usr/bin/env bash
    set -euo pipefail
    for suite in latest union intermediate group count pivot evidence link exists unknown-type proof selection composition normalization knowledge alarm-power; do
        node "tests/feature-$suite.mjs" "$2" {{quote(exam_deploy_root)}}/"$1"/dsh/db.sqlite
    done

# 独立验证内存 JS 后端，不替换 Dari 生产编译器。
test-telora-memory-js:
    cd vendors/telora && cargo build -p telora-host-wasm --target wasm32-unknown-unknown --profile wasm-release --no-default-features --features compiler
    node tests/telora-memory-js.mjs

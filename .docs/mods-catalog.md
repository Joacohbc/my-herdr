# Catálogo de Mods y Scripts (`my-herdr`)

Inventario empírico de todos los módulos y utilidades presentes en el repositorio.

---

## 1. Mods Personalizados (`mods/`)

### 1.1 `files-search` (`mods/files-search/`)
Explorador de archivos perezoso con buscador estilo VS Code e iconos oficiales de Material Icon Theme.

- **Archivos:** `main.js`, `search.js`, `material-icons.js`, `micons/*.svg`, `chevron-*.svg`, `file.svg`, `folder.svg`, `mod.json`.
- **Búsqueda (`search.js`):**
  - Modos `Text` (contenido) y `Files` (rutas), debounce `180 ms`, secuencia monotónica `searchSeq`, timeout `8 s`, tope `300` coincidencias / `200` archivos.
  - Selección automática de backend en local y SSH: `rg` → `git grep --untracked` → `grep -rnI` (contenido) y `fd` → `git ls-files` → `find -prune` (archivos).
  - Toggles: `Aa` (Match Case), `ab` (Whole Word), `.*` (Regex) y `⋯` (Include, Exclude extra y exclusiones por defecto activadas).
  - La consulta se pasa siempre como argumento posicional (`"$1"`) con `--`.
- **Interacciones:**
  - Clic normal: abre en `file-viewer` dentro de la pestaña actual (reutiliza el visor activo no sucio —renombrando la pestaña si es solo visor— o hace split a la derecha; si el visor actual tiene cambios sin guardar, abre una pestaña nueva). En **Modo Editor** resalta además el archivo activo en el árbol y prioriza edición `Raw`.
  - `Ctrl + clic`: abre en nueva pestaña dedicada deduplicada (`solo: true`, saltando a la pestaña existente en el Space activo si ya está abierto).
  - `Shift + clic`: abre un split adicional de `file-viewer`.
  - **Slots (`files` / `editor-files`):** soporta `props().slot === "editor-files"` para mostrarse como `Explorer` fijo a la izquierda de `main` durante el Modo Editor manteniendo el control de visibilidad y evicción independiente.
  - **Creación y edición rápida:** botones `+File` y `+Dir` en la barra superior (crean en la raíz del espacio activo vía `command-palette`) y reacción automática a `shared("files-search.refresh")` para refrescar y expandir carpetas padre.
  - **Clic derecho:** abre menú contextual popup (`New File…`, `New Folder…`, `Copy Relative Path`, `Copy Absolute Path`, `Copy Name`, `Open in New Tab`, `Edit in Terminal (micro/nano)` con autodetección local/SSH, y `Delete…` con confirmación en popup, conteo de elementos en carpetas y envío a papelera vía `gio trash`/`trash-put` o `rm` pasando la ruta como `"$1"`).
  - **Refresco en tiempo real:** los eventos de `watchFolder` actualizan el árbol y el estado Git incluso con la ventana sin foco (y podan automáticamente carpetas expandidas eliminadas).
- **Límites de RAM:** `PER_FOLDER = 250`, `TOTAL = 1500`, `MAX_OPEN_FOLDERS = 24` (LRU), `MAX_SAVED_CONTEXTS = 8` (máx. 10 carpetas), `MAX_SCANS = 4`, evicción automática tras `30 s` oculto o señal `herdr.gc`.

### 1.2 `file-viewer` (`mods/file-viewer/`)
Visor y editor multi-formato con hibernación automática y zoom interactivo (`Ctrl + rueda`, pinch y botones en `pane-custom`).

- **Archivos:** `main.js`, `preview.js`, `mod.json` (`"focusable": true`).
- **Formatos soportados:**
  - **Markdown (`.md`, `.markdown`, `.mdx`):** `TextView.markdown` seleccionable y scrolleable con resaltado `.highlight_range(...)` + toggle `Preview` / `Raw` editable.
  - **Imágenes y SVG (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.ico`, `.svg`, `.avif`):** symlink local o decodificación base64 remota (máx. 6 MB) en `data/fv-preview/`; los `.svg` se reescalan a `1024 px` manteniendo `viewBox` y permiten toggle `Preview` / `Raw` editable.
  - **CSV / TSV (`.csv`, `.tsv`):** parser RFC-4180 con autodetección de delimitador (`,`, `;`, `\t`), tabla estilo Excel paginada (`200` filas/página, máx. `5000 × 60`), columnas resizables (`56–640 px`), ordenamiento numérico/alfabético por columna, filtro Excel multiselección por columna (`▾`), buscador global con autocompletado `@Col:val1,val2` (comillas, `Tab`/`Shift+Tab` + `Enter`, caché LRU de 200 valores únicos) y edición de celdas con barra de fórmula + toggle `Preview` / `Raw`.
  - **PDF (`.pdf`):** `pdfinfo` + `pdftoppm` página a página (`← Prev` / `Next →`), borrando el PNG anterior inmediatamente.
  - **Código / Texto:** `EditorState` editable (solo lectura si supera `250 KB`), syntax highlighting con tokens de `theme()`, `Wrap` y salto a línea/columna.
- **Edición segura:** estado `*` en título (`meta.dirty`), barra `* Unsaved changes` con `✓ Save (Ctrl+S)` y `↺ Discard`, y bloqueo de hibernación mientras existan cambios sin guardar. En **Modo Editor**, los archivos `.md`, `.csv`/`.tsv` y `.svg` se abren directamente en modo `Raw` editable con foco automático (cargando `Preview` bajo demanda) y las pestañas `solo` aceptan saltos de línea (`jumpOnly`).

### 1.3 `changes-history` (`mods/changes-history/`)
Panel de Source Control estilo VS Code compatible con repositorios locales y SSH.

- **Archivos:** `main.js`, `hunks.js`, `scm-status.js`, `stash.js`, `vscode.js`, `vscode.svg` (icono 16×16 local, sin acoplamiento a `system-monitor`), `github.js`, `material-icons.js` (solo iconos de archivo, sin tabla de carpetas), `changes.svg`, `mod.json`.
- **Funcionalidades:**
  - **Estados y colores SCM estilo VS Code (`scm-status.js`):** colorea nombres e insignias según estado (`A` `#81b88b`, `M`/`T` `#E2C08D`, `D` `#c74e39` con tachado en el nombre, `R`/`C` y `U` `#73C991`, conflicto `!` `#e4676b`), detecta renombres y copias (`git status --porcelain=v1 -z --untracked-files=all`, sin `--no-renames`) mostrando `origPath →` en el subtítulo, preserva `origPath` en `diff` y `unstage` (`git diff --cached -- origPath path`, `git reset HEAD -- origPath path`), y agrupa conflictos (`DD`, `AU`, `UD`, `UA`, `DU`, `AA`, `UU`) en la sección **Merge Changes** con acción `+` (`Mark as resolved` → `git add --`), bloqueando commits mientras existan conflictos sin resolver.
  - **Commit inteligente y acciones rápidas:** caja de mensaje + botón dividido `✓ Commit` con menú desplegable (`✓ Commit` inteligente —commitea lo staged o hace `git add -A` si no hay staged—, `✓ Commit Staged`, `↑ Commit & Push` y `✎ Commit (Amend)` con verificación `git merge-base --is-ancestor HEAD @{u}` y confirmación obligatoria si `HEAD` ya fue enviado al remoto), además de acciones rápidas (`S+` Stash + menú `▾`, `↓` Pull, `↑` Push, botón de VS Code, `↻` Refresh) y enlace directo `↗` en la píldora de rama cuando existe rama remota rastreada (`@{u}` o `origin/<rama>`).
  - **Abrir en VS Code (`vscode.js`):** botón con icono local `mods/changes-history/vscode.svg` (16×16, sin acoplamiento a `system-monitor`) en el encabezado del panel (abre la raíz del repositorio) y en las pestañas de diff standalone (abre repositorio y archivo actual) lanzando `code --new-window --profile herdr-scm --disable-extensions --disable-extension GitHub.copilot-chat --disable-extension TypeScriptTeam.jsts-chat-features --` y sincronizando automáticamente el `settings.json` del perfil `herdr-scm` (`chat.disableAIFeatures`, `chat.agent.enabled`, `chat.agentsControl.enabled`, `chat.commandCenter.enabled`, `editor.inlineSuggest.enabled`, `workbench.secondarySideBar.defaultVisibility`) para abrir un editor plano sin extensiones ni características de IA; disponible solo en repositorios locales (atenuado en sesiones SSH).
  - **Diff virtualizado, Diff Overview Ruler y gestión por bloque / hunk (`hunks.js`, `scm-status.js`):** disponible en pestañas standalone y en la vista inline. Aplica la paleta `DIFF_COLORS` estilo VS Code (`addBg`/`delBg`, franja izquierda de `3 px` con `rulerEdgeAdd`/`rulerEdgeDel` y signo `+`/`-` con `addSign`/`delSign`) junto a un **Diff Overview Ruler** derecho de `16 px` (hasta `MAX_RULER_BUCKETS = 120` cubetas con carriles rojo/verde y clic para saltar a cualquier posición vía `VirtualListScrollHandle`). La barra de bloques (`Block i/N`, línea `L<n>`, navegación `↑`/`↓` con desplazamiento automático al inicio del bloque mediante `diffScroll.scroll_to_item(..., "center")`, `+ Stage block`, `↺ Revert block` con confirmación obligatoria y `− Unstage block`) se sincroniza al hacer clic en cualquier fila (`on_item_click` / `on_item_secondary_click`), al pulsar en la regla o con `↑`/`↓`. Aplica parches mediante `git apply --whitespace=nowarn` con tope `MAX_PATCH_BYTES = 100_000` bytes UTF-8 (`utf8ByteLength()`) y hunks acotados por `MAX_DIFF_LINES = 1000` (los bloques truncados y los archivos renombrados/copiados `R`/`C` deshabilitan acciones por bloque y remiten a las acciones por archivo). La cabecera del diff standalone incluye además conmutador `Working ⇄` / `Staged ⇄` y acciones a nivel archivo (`+ File` / `− File`).
  - **Stash completo (`stash.js`):** menú desplegable `▾` junto a `S+` (`Stash All (incl. untracked)` `-u`, `Stash Tracked`, `Stash Staged` `--staged`), acción `S` por archivo en `Changes`, toggle persistido `Keep staged` (`localStorage["sc.stashIndex"] === "1"`, desactivado por defecto, opt-in para pasar `--index` a `apply`/`pop`), `Clear` con confirmación obligatoria e inspección de archivos (máx. `400`, incluyendo archivos sin seguimiento en `stash^3` y archivos solo en índice en `stash^2` con `origPath` preservado) y diff de cada stash al hacer clic (inline) o `Ctrl + clic` (pestaña nueva dedicada).
  - Panel superior scrolleable (`Merge Changes`, `Staged Changes` y `Changes`) separado por un **divisor horizontal resizable** (`localStorage["sc.bottomH"]`) del panel inferior (`Stashes`, `Graph` y `Pull Requests`).
  - **`Graph`:** muestra la fecha (`YYYY-MM-DD`) junto al hash corto en cada commit, incluye buscador por mensaje (`git log --fixed-strings --regexp-ignore-case --grep=...` con debounce de `220 ms`), selector desplegable de rama (`Current`, `All branches`, locales y remotas hasta `150` ramas) y paginación por fecha (`--before=<epoch>`, límite explícito de `1000` commits por página con navegación `← Newer` / `Latest` / `Older commits →`).
  - **`Pull Requests` (`github.js`):** integración bajo demanda con GitHub mediante `gh` CLI en el repositorio actual (local y SSH) con buscador (`280 ms` debounce), filtro por estado (`Open`, `Merged`, `Closed`, `All`), apertura directa en navegador (`↗` vía `cx.open_url`), vista de detalle con archivos/diff virtualizado y `Checkout` (`gh pr checkout`).
  - En `Merge Changes`, `Staged Changes` y `Changes`, clic normal abre el diff virtualizado en la pestaña actual (reutilizando un panel de diff existente vía `shared("changes.diff.open")` o haciendo split a la derecha); `Ctrl + clic` en archivos, stashes, commits de `Graph` o PRs abre la vista de diff dedicada en una nueva pestaña (con hibernación automática en segundo plano tras `45 s`).
  - Confirmación obligatoria en rojo (cancelable con `Esc`) antes de `Discard`, `Delete untracked file`, `Revert block`, `Drop stash`, `Clear all stashes` o `Amend` de un `HEAD` ya publicado en `@{u}`.
  - Publica `shared("changes.badge")` continuamente (con verificación liviana cada `15 s` cuando el panel está oculto) y sincroniza el panel desde pestañas de diff standalone mediante `shared("changes.refresh")` (`{ seq, root }`) tras acciones por bloque.

### 1.4 `pane-custom` (`mods/pane-custom/`)
Encabezado unificado para todos los paneles del layout `my-herdr`.

- **Archivos:** `main.js`, `mod.json` (incluye entradas `palette` para `Close tab` y `Reopen closed tab`), `close.svg`, `split-down.svg`, `split-right.svg`, `zoom.svg`, `unzoom.svg`.
- **Responsabilidades:** muestra icono, nombre (con `* ` si `meta.dirty`), subtítulo, estado del agente, controles de `file-viewer` (`Preview`/`Raw`, `Wrap`, zoom del visor) o zoom global en terminales, y los 4 botones de acción montados de forma fija (`opacity: 0.4` en reposo → `1` en hover/zoom para evitar `layout shift`). Gestiona el historial acotado (máx. 8) de cierre/reapertura de paneles y pestañas (incluyendo visores `file-viewer` y diffs de archivo de `changes-history`) y poda `file-viewer.meta` y `changes.pane.meta` huérfanos.

### 1.5 `tabs-custom` (`mods/tabs-custom/`)
Clon personalizado de la barra de pestañas `tabs`.

- **Archivos:** `main.js`, `mod.json` (entradas `palette` para `Toggle Editor Mode` y `Toggle Gemini Panel`), `editor.svg`, `web.svg`, `win-close.svg`, `win-max.svg`, `win-min.svg`, `win-restore.svg`.
- **Responsabilidades:** conserva el comportamiento nativo de pestañas, añade el botón toggle `Editor` (`Ctrl + Shift + E` / `tabs-custom.toggle_editor_mode`, colapsa `sidebar` a rail `44 px` y muestra `editor-files` fijo a la izquierda), añade el botón `Web` (abre el popup `web-launcher`), añade el botón `Gemini` (`Ctrl + Shift + G` / `tabs-custom.toggle_gemini_panel`, muestra el panel `gemini-chat` e indicador de streaming/sin leer vía `shared("gemini.status")`), muestra icono de archivo y prefijo `* ` en pestañas `file-viewer` sucias, muestra un **badge circular flotante** en la esquina superior derecha del botón `Changes` leyendo `shared("changes.badge")` y publica de forma diferida el historial MRU acotado (`shared("switcher.mru")`, máx. `24`) al cambiar de espacio o pestaña activa.

### 1.6 `system-monitor` (`mods/system-monitor/`)
Monitor en vivo de CPU, RAM y árbol de procesos en la barra lateral izquierda + motor de limpieza automática.

- **Archivos:** `main.js`, `stack-resize.js`, `mod.json`, `icons/*.svg` (Papirus-Dark, Devicon, Herdr), todos con `width`/`height` normalizados a `16` px (ver regla de tamaño intrínseco en `code-conventions.md`).
- **Responsabilidades:**
  - Muestreo compacto vía `ps` + `awk` (`/proc/stat`, `/proc/meminfo` incluyendo Swap), polling adaptativo (`3 s` activo, `8 s` sin foco, pausado si la ventana no es visible o cuando el panel está minimizado).
  - Colapsable a barra de `62 px` (`System ▸` / `System ▾` vía `layout.resize`) restaurando su última altura expandida en `px`, y manejador superior de *resize por empuje* (**D17**) que conserva el tamaño de los bloques superiores/inferiores desplazándolos contra `spaces` y descolapsa automáticamente al agrandarse.
  - Atribución profunda por `pid`/`ppid` bajo la aplicación raíz (indicador `+N` y desglose expandible al hacer clic).
  - Modo rail compacto (`width < 140 px`): `C % / R %` + iconos 16×16 con alertas visuales (`<4%`, `4–10%`, `10–20%`, `≥20%`).
  - Limpieza automática cada `60 s` (y botón manual `GC`): purga terminales `finished` con `hc rm`, poda metadatos huérfanos y emite `herdr.gc`.

### 1.7 `web-launcher` (`mods/web-launcher/`)
Modal centrado (`430×420`) para abrir el navegador o un enlace en un perfil específico de Google Chrome o en una sesión limpia.

- **Archivos:** `main.js`, `mod.json` (`"place": "none"`, `"focusable": true`, overlay `430×420`).
- **Funcionalidades:**
  - Detecta automáticamente si hay una URL (`http://`, `https://` o `localhost`) en el portapapeles (`cx.read_from_clipboard()`) y la pre-rellena en el campo de entrada (o recibe `props().url` al abrirse desde `ports-monitor`).
  - Muestra chips clicables de los puertos HTTP/HTTPS activos publicados en `shared("ports.http")`.
  - Lista dinámicamente los perfiles instalados en `~/.config/google-chrome/Local State` junto a la opción `Clean` (perfil temporal aislado en `/tmp/herdr-web-clean-*`), recordando la última selección en `shared("web-launcher.profile")`.
  - Permite abrir en pestaña normal (`Abrir navegador ↗` / `Abrir link ↗`, también con `Enter`) o como ventana minimalista (`App ❐` vía `--app`). Cero procesos ni timers en segundo plano.

### 1.8 `ports-monitor` (`mods/ports-monitor/`)
Monitor en tiempo real de puertos en escucha en la barra lateral izquierda con clasificación de sistema, detección de protocolo e integración directa con `web-launcher`.

- **Archivos:** `main.js`, `detector.js`, `stack-resize.js`, `mod.json`, `icons/*.svg` (`http`, `https`, `db`, `mq`, `tcp`, `udp`, `sys`).
- **Funcionalidades:**
  - Muestreo en tiempo real vía `ss -H -tulnp` (`1.5 s` activo, `5 s` sin foco; detenido por completo cuando está minimizado o la ventana oculta), actualizando GPUI solo cuando cambia la firma de puertos.
  - Diferencia puertos de sistema (puertos conocidos como DNS `53`, mDNS `5353`, CUPS `631`, Tailscale `41641`, `127.0.0.53/54`, daemons OS) con toggle `Sys N`.
  - Identifica protocolos (`HTTP`, `HTTPS`, `DB`, `MQ`, `TCP`, `UDP`) mediante tabla conocida + sonda HTTP/HTTPS perezosa (`curl`, caché acotada `MAX_PROBE_CACHE = 128`, limpiada en `herdr.gc`), filtros por protocolo (`All | HTTP | DB | TCP | UDP`) y badge de exposición (`localhost`, `0.0.0.0`, `tailscale`).
  - Clic en puertos HTTP/HTTPS abre el modal `web-launcher` pre-rellenado; clic en otros puertos copia `host:port`. Publica `shared("ports.http")` (máx. `32`).
  - Colapsable a barra de `64 px` (`Ports ▸` / `Ports ▾` vía `layout.resize`) restaurando su última altura expandida en `px`, manejador superior de *resize por empuje* (**D17**) con descolapso automático al agrandarse, y modo rail compacto (`width < 140 px`) con iconos + número de puerto (en rail solo se muestra el icono `icons/port.svg` y `N/A` debajo, sin chips de puertos).

### 1.9 `agents-custom` (`mods/agents-custom/`)
Clon personalizado del panel `agents` de la barra lateral izquierda.

- **Archivos:** `main.js`, `stack-resize.js`, `mod.json`.
- **Funcionalidades:** conserva agrupación/prioridad, sub-agentes y pines del mod nativo, hereda la fuente global (**D11**), añade un **modo compacto vertical** (al pulsar `Agents ▾` o achicar el panel a `< 86 px`, `min: 60 px`) con chips de estado, e incorpora un manejador superior de *resize por empuje* (**D17**) que preserva las alturas de los bloques vecinos contra `spaces`.

### 1.10 `command-palette` (`mods/command-palette/`)
Paleta de comandos unificada (`Ctrl + Shift + P`), conmutador rápido estilo *Alt-Tab* entre Spaces y Tabs (`@`), ejecutor de comandos en terminal con prefijo `>`, gestor de aliases configurables y diálogo de creación/edición rápida (`micro`/`nano`).

- **Archivos:** `main.js`, `actions.js`, `mod.json` (`"place": "none"`, `"focusable": true`, popup superior `640×480`, cero RAM en reposo).
- **Funcionalidades:**
  - **Modo Unificado (por defecto):** muestra primero los Spaces y Tabs abiertos ordenados por uso reciente (`shared("switcher.mru")`, destacando el destino previo con el badge `Last` y el activo con `Current`) y debajo todos los comandos nativos de `commands()` con sus atajos reales de `keys()` más las acciones personalizadas de `my-herdr`. Permite recorrer con `↑`/`↓` o `Tab`/`Shift + Tab` (con auto-scroll mediante `ScrollHandle`) y saltar al Space o Tab con `Enter` (`space.select` + `tab.select`).
  - **Modo Switch (`@` o `@ Switch`):** filtra únicamente Spaces y Tabs abiertos con chips rápidos `All | Spaces | Tabs` navegables con `←` / `→` (con búsqueda vacía), mostrando nombre limpio de pestaña/agente, espacio, rama Git, máquina remota y punto de estado (`working`, `blocked`, `done`). `Backspace` en vacío vuelve al modo unificado.
  - **Modo Ejecutor (`>`):** al escribir `>` (o pulsar `> Run`), filtra aliases cargados de `~/.config/herdr-app/command-aliases.json` (máx. `100`) y comandos recientes (`shared("command-palette.recent")`, máx. `10`). Permite ejecutar comandos arbitrarios o aliases en una nueva terminal (`Enter` según destino configurado `Tab`/`Split →`, `Shift + Enter` en split derecho, toggle `Keep open` / `Auto-close`), añadir nuevos aliases inline (`+ Add Alias`) o abrir `command-aliases.json` en `file-viewer` (`Edit JSON`).
  - **Creación y edición rápida (`micro`/`nano`):** crea archivos o carpetas con soporte de rutas anidadas (`mkdir -p --`, argumentos posicionales `"$1"`, validación contra `..`, compatible con local y SSH) y autodetecta `micro` → `nano` → `vi` en la máquina destino para abrir el archivo directamente en terminal.

### 1.11 `docker-monitor` (`mods/docker-monitor/`)
Bloque `docker` del sidebar izquierdo (debajo de `ports-monitor`) con los contenedores Docker y su consumo de CPU/RAM.

- **Archivos:** `main.js` (vista), `docker.js` (muestreo y acciones), `stack-resize.js` (copia), `icons/docker.svg`, `mod.json`.
- **Muestreo:** `docker ps -a --format '{{json .}}'` + `docker stats --no-stream` (solo si hay contenedores corriendo) cada `5 s`, o `15 s` colapsado o con la ventana sin foco. Sidebar oculto: sin polling; tras `30 s` vacía contenedores e historial. Si el daemon falla, muestra el error y reintenta cada `60 s`.
- **Vista:** agrupada por proyecto de compose (`com.docker.compose.project`, colapsable) con totales; cada fila muestra solo estado, nombre, CPU y RAM (`—` si un contenedor corriendo aún no tiene stats). Al pasar el mouse se expande con imagen, puertos, estado, barra de RAM, sparkline de CPU (`30` muestras), PIDs y acciones. Filtro `Running`/`All` en `localStorage`. Modos compacto (`CPU · RAM` totales) y rail (logo + chip `C %` / `R` con CPU y RAM totales, como `system-monitor`).
- **Acciones:** `Logs` (`docker logs -f --tail 200`) y `Shell` (`docker exec -it … sh`) en pestaña nueva vía `terminal.open { argv }`; `Restart`/`Start` directos; `Stop`/`Remove` con confirmación en línea dentro de la propia fila. Mientras una acción corre, la fila muestra spinner + `Stopping…`/`Restarting…` y bloquea nuevas acciones sobre ese contenedor. El ID siempre va tras `--`.
- **Límites:** máx. `64` contenedores y `30` muestras de CPU por contenedor vivo.

### 1.12 `ai-usage` (`mods/ai-usage/`)
Bloque `usage` del sidebar izquierdo (último del stack) con la cuota y el modelo más usado de Claude Code y Antigravity.

- **Archivos:** `main.js` (vista), `node.js` (config, resolución de Node y ejecución), `collect.mjs` (agregador fuera del sandbox), `stack-resize.js` (copia), `icons/usage.svg`, `mod.json`.
- **Configuración (`ai-usage.json`):** enlazado a `~/.config/herdr-app/ai-usage.json`. `"node"`: binario o *home* de Node (`<home>/bin/node`, admite `~`); vacío = `command -v node` y luego `$SHELL -ic 'which node'` (recoge nvm/fnm/volta del shell interactivo). `"claude"` y `"agy"`: binarios de los CLIs (vacío = misma resolución con `which`). `"claudeQuota"` / `"antigravityQuota": false` desactivan cada consulta de cuota.
- **Recolección (`collect.mjs`):** cada `60 s` expandido o `5 min` colapsado, solo con el sidebar visible; devuelve ~1 KB de JSON.
  - **Claude Code:** lectura incremental (offset por archivo) de `~/.claude/projects/**/*.jsonl` modificados en 7 días, deduplicando por `message.id` + `requestId`, en buckets de 5 min por modelo.
  - **Cuota de Claude:** `claude -p /usage --output-format json --no-session-persistence` (comando local, 0 tokens). Su `result` es texto: se parsean las líneas `Current session/week (...): N% used · resets <fecha> (<zona>)` convirtiendo la fecha con `Intl` a la zona indicada. El directorio vacío `~/.claude/session-env/<session_id>` que deja se elimina con `rmdir` tras `1,5 s`. Caché de `5 min`; no se lee el token OAuth.
  - **Antigravity:** `node:sqlite` en solo lectura sobre `~/.gemini/antigravity{,-cli}/conversations/*.db`; modelo y tokens desde `gen_metadata` (protobuf: campo `1.4` = `{2: input, 3: output, 5: caché}`, mapeo inferido, no documentado), hora interpolada desde `steps.metadata`. Generaciones y tokens (input + output, sin caché) en 5 h/7 días.
  - **Cuota de Antigravity:** `agy -p /usage --output-format json` (comando local, 0 tokens) devuelve grupos (`Gemini Models`, `Claude and GPT models`) con buckets `5h`/`weekly` (`remaining_fraction`, `reset_time`); se muestran como porcentaje usado. Caché de `5 min`.
- **Herramientas ausentes:** una sección (Claude Code / Antigravity) solo se muestra si existe su carpeta de datos (`~/.claude/projects`, `~/.gemini/antigravity*/conversations`) o su CLI; sin ninguna, el bloque indica `No Claude Code or Antigravity found`. Si hay historial pero falta el CLI, se ven las estadísticas locales con una nota gris (`Quota needs the … CLI`). Los CLIs no encontrados se recuerdan `30 min` en la caché (invalidado al cambiar la ruta configurada) para no abrir el shell interactivo en cada refresco. Sin Node.js, el bloque muestra un aviso gris con la clave `"node"` y solo reintenta al cambiar `ai-usage.json` o pulsar `↻`.
- **Caché:** `~/.config/herdr-app/data/ai-usage/cache.json` (máx. `600` archivos, buckets podados a 7 días, `4000` generaciones por conversación, escritura atómica).
- **Vista:** cada sección (Claude Code, Antigravity) está plegada por defecto y se despliega con un clic en su cabecera (estado en `localStorage` `usage.openSections`). Plegada muestra solo las barras de cuota (5 h, semanal y por modelo/grupo) con tiempo al reinicio; desplegada añade el resumen local de 5 h/7 días y el top `4` modelos con porcentaje. Las cuotas usan color semántico (`ansi2` < 70 %, `blocked` 70–90 %, `ansi1` ≥ 90 %), distinto del `accent` del ranking. Rail: icono + `N/A` fijo. Compacto: icono de Claude + `5h % · wk %` e icono de Antigravity + `5h % · wk %` (grupo Gemini; `icons/claude.svg`, `icons/antigravity.svg`). `↻` fuerza una actualización completa al instante (`--force`): re-resuelve Node, ignora la caché de cuota de `5 min` y los CLIs marcados como no encontrados, y consulta `claude`/`agy` en paralelo (~7 s).

### 1.13 `gemini-chat` (`mods/gemini-chat/`)
Cliente nativo GPUI de **Gemini Web** (`gemini.google.com`) en el panel derecho (`panel-body` → `gemini`, `Ctrl + Shift + G`) con streaming en tiempo real e importación de cookies por perfil de Chrome.

- **Archivos:** `main.js` (vista de chat), `settings-view.js` (ajustes de modelo y cookies de Chrome), `node.js` (configuración, resolución de Node, arranque del worker, picker y adjuntos), `storage.js` (historial local acotado y estado de secretos), `worker.mjs` (servidor WebSocket RFC 6455 efímero en `127.0.0.1:0` sin dependencias npm), `chrome-cookies.mjs` (extractor de cookies de Chrome con `node:sqlite` + D-Bus `org.freedesktop.secrets` vía `python3`, con respaldo en `secret-tool`/`kwallet-query`), `icon.svg` (16×16), `temp.svg` (16×16), `mod.json`.
- **Configuración y secretos:** `gemini-chat.json` (enlazado a `~/.config/herdr-app/gemini-chat.json`) define `node` y `chromeProfile` por defecto sin listas estáticas de modelos. Los modelos disponibles (con su etiqueta, `capacity`, `capacityField` y `modelNumber` para `x-goog-ext-525001261-jspb`) se descubren dinámicamente desde la propia cuenta web en `gemini.google.com` mediante `batchexecute` `otAQ7b` (`MAX_DISCOVERED_MODELS = 20`, usando `Auto` como respaldo si la lista llega vacía), se cachean en `~/.config/herdr-app/data/gemini-chat/models.json` (tope `21`) y se refrescan con `↻ Sync` o al copiar cookies. Las preferencias de UI se guardan en `~/.config/herdr-app/data/gemini-chat/prefs.json` sin ensuciar el repositorio, y las cookies `__Secure-1PSID`/`__Secure-1PSIDTS` viven únicamente en `~/.config/herdr-app/gemini-chat.secret.json` (`0600`, fuera de Git y nunca en `shared.json`).
- **Importación de cookies por perfil de Chrome:** el panel `⚙` lista dinámicamente los perfiles de `~/.config/google-chrome/Local State`, ofrece **`Copy cookies from profile`** (copia temporal `0600` de `Cookies`, descifra `v11`/`v10` y guarda el secreto sin exponer valores en `stdout`), **`Chrome ↗`** para abrir `gemini.google.com` en ese perfil y campos enmascarados opcionales como respaldo manual. El worker persiste automáticamente cualquier `__Secure-1PSIDTS` rotado en `Set-Cookie`.
- **Interacciones, adjuntos, imágenes y modo temporal:** respuestas renderizadas con `TextView.markdown(...).selectable(true).raw_html(false)`, vista previa inline de imágenes generadas por Gemini descargadas con cookies a `data/gemini-chat/media/` (máx. `32` archivos LRU, clic para abrir a pantalla completa en `file-viewer`), compositor `Textarea` auto-creciente (`Ctrl + Enter` o `Send`), botón `Stop` (`abort`), adjuntos reales subidos a `https://content-push.googleapis.com/upload` (respaldo en `https://push.clients6.google.com/upload/`, `+ File` con respaldo en `zenity`, `+ Img` / `Ctrl + V` desde portapapeles vía `xclip`/`wl-paste`, `+ <archivo abierto>` de `file-viewer` o *drag & drop*, máx. `4` archivos de `10 MB` con chips en el compositor y miniatura `64×64` en mensajes enviados), edición inline de mensajes enviados (`Edit` → `Save & Send` revirtiendo el contexto `prevWebContext` para regenerar desde ese turno), modo **Chat temporal** (`temp.svg` en cabecera: envía `innerReq[45] = 1`, no persiste en historial local y limpia cualquier `cid` residual vía RPC `GzXR5e` al salir/cerrar), `Copy`, `→ Term` (`hc send`) y confirmación explícita antes de borrar hilos o limpiar el historial.
- **Límites de RAM y ciclo de vida:** máx. `50` conversaciones en `data/gemini-chat/`, máx. `100` mensajes por hilo, auto-apagado del worker tras `90 s` sin clientes ni streams activos, y evicción automática tras `30 s` oculto o ante `herdr.gc` (protegida mientras exista un stream en curso o borrador escrito).

---

## 2. Scripts y Configuración (`scripts/`, `install.sh`, `layouts/`)

| Archivo | Propósito |
| --- | --- |
| `install.sh` | Crea los symlinks de `layouts/my-herdr.json`, `command-aliases.json`, `ai-usage.json`, `gemini-chat.json` y los 13 mods hacia `~/.config/herdr-app/`, ejecuta `scripts/apply-keys.js` y valida todos los mods con `herdr-app check`. |
| `ai-usage.json` | Configuración de `ai-usage` (`node`: binario o home de Node; `claude`/`agy`: binarios de los CLIs; `claudeQuota`/`antigravityQuota`) enlazada a `~/.config/herdr-app/ai-usage.json`. |
| `gemini-chat.json` | Configuración pública de `gemini-chat` (`node`, `chromeProfile`) enlazada a `~/.config/herdr-app/gemini-chat.json` (sin secretos ni modelos hardcodeados). |
| `command-aliases.json` | Lista configurable de aliases (`{ name, command, description, place, keepOpen }`) consumida por `command-palette` en modo `>`. |
| `scripts/apply-keys.js` | Sincroniza atajos de flechas (`Alt + ←/↓/↑/→`, `Alt + Shift + ←/↓/↑/→`), pestañas (`Ctrl+T`, `Ctrl+W`, `Ctrl+Shift+T`), Modo Editor (`Ctrl+Shift+E` → `tabs-custom.toggle_editor_mode`), panel Gemini (`Ctrl+Shift+G` → `tabs-custom.toggle_gemini_panel`) y paleta (`Ctrl+Shift+P` → `mod.open:command-palette`) en `"global"`, `"layout:my-herdr"` y `"terminal"` dentro de `~/.config/herdr-app/keys.json`. |
| `scripts/build-icons.js` | Compacta el mapa de Material Icon Theme desde `mods/files-search/material-icons.js` a tablas invertidas perezosas con `releaseIconCache()` para `files-search` (archivos + carpetas) y `changes-history` (solo archivos). |
| `layouts/my-herdr.json` | Definición del árbol de layout activo en Herdr App. |

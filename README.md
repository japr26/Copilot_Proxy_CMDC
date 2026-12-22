# Copilot → Command Code Session Proxy

Proxy HTTP local (loopback) que inyecta automáticamente la cabecera `CommandCode-Session-Id` en las peticiones BYOK de **GitHub Copilot** (app de escritorio, CLI o VS Code) hacia **Command Code Provider API** (`https://api.commandcode.ai/provider/v1`).

- Sin dependencias externas: solo Node.js 18+.
- No modifica el cuerpo de la petición ni guarda prompts en disco.
- Streaming SSE en tiempo real, con cancelación real del upstream si el cliente corta la generación.
- Compatible con `/chat/completions`, `/responses` y `/messages`.
- Incluye un filtro de compatibilidad para VS Code: elimina los ítems nativos `tool_search_call` / `tool_search_output` que Command Code rechaza en `/responses` (desactivable con `PROXY_RESPONSES_COMPAT=0`).
- Respeta cabeceras nativas de sesión si algún día Copilot las envía.

> Proyecto no oficial. No está afiliado a GitHub ni a Command Code. Licencia MIT.

## Por qué existe

A partir del **23 de diciembre de 2026 a las 00:00 UTC**, Command Code Provider API exige un identificador de sesión estable por conversación en `POST /provider/v1/chat/completions`, `/responses` y `/messages`. Si falta, responde `400 session_id_required` sin llegar al modelo ni cobrar la petición.

El cliente de GitHub Copilot con BYOK no envía esa cabecera (ni ninguna de las que Command Code reconoce como alternativa). Este proxy se coloca entre Copilot y Command Code y:

1. Deja pasar la petición intacta si ya trae una sesión nativa válida.
2. Si no, usa un identificador de sesión que el propio cliente envíe en el cuerpo (por ejemplo `prompt_cache_key`).
3. Si tampoco existe, deriva un identificador estable por conversación a partir del **primer mensaje de usuario**.

Referencias oficiales: [Provider API](https://commandcode.ai/docs/provider) y [Session ID Required](https://commandcode.ai/docs/troubleshooting/errors/session_id_required).

## Inicio rápido

```bash
git clone https://github.com/japr26/Copilot_Proxy_CMDC.git
cd Copilot_Proxy_CMDC

# No hace falta npm install: cero dependencias.
npm start
# o: node commandcode-session-proxy.mjs
```

En Windows, para lanzarlo en una ventana que lo mantiene vivo mientras esté abierta:

```powershell
.\start-proxy.ps1
```

Salida esperada:

```text
[CommandCode Proxy] v2.0.0 escuchando en http://127.0.0.1:8787/v1 -> https://api.commandcode.ai/provider/v1
```

Comprueba que está vivo:

```bash
curl http://127.0.0.1:8787/__health
```

## Configuración en GitHub Copilot (BYOK)

En la configuración de proveedores BYOK de la app de GitHub Copilot:

| Campo | Valor |
| --- | --- |
| Provider / Type | OpenAI-compatible (BYOK) |
| Base URL | `http://127.0.0.1:8787/v1` |
| API Key | Tu clave de Command Code Studio (`cc_...`) |
| Model ID | `deepseek/deepseek-v4.1-flash` (o cualquier modelo del catálogo; consulta `GET http://127.0.0.1:8787/v1/models`) |
| Wire API | **Chat Completions** (recomendado; si el formulario lo permite) |
| Custom headers | `{}` (vacío) |
| Max Prompt Tokens | `616000` |
| Max Output Tokens | `384000` |
| Max Context Window Tokens | `1000000` (si el formulario lo ofrece) |

Notas de configuración:

- **Límites de tokens:** el catálogo de Command Code publica `context_length: 1000000` para `deepseek/deepseek-v4.1-flash`. La suma `616000 + 384000 = 1.000.000` evita configurar un prompt de 750.000 con 384.000 de salida (1.134.000 > contexto real). Verifica el límite de salida real del modelo antes de asumir 384.000: `GET /provider/v1/models` no lo expone.
- **Wire API:** `Chat Completions` es la ruta con la derivación más predecible. `/responses` también está soportado si el historial llega en `input`; si Copilot usa `previous_response_id` y `input` solo trae el último turno, la derivación podría cambiar entre turnos: en ese caso usa Chat Completions o aprovecha `prompt_cache_key` (ver más abajo).
- **MCP en VS Code:** si vas a usar servidores MCP desde VS Code, configura `"apiType": "completions"` (Chat Completions). En una prueba con Command Code, las herramientas MCP solo funcionaron con `completions`; con `responses`, VS Code usa su `tool_search` nativo y esas herramientas no llegan al modelo a través de Command Code. El filtro de v2.0.1 evita el `400`, pero no transporta las herramientas descubiertas por `tool_search`.
- **Custom headers:** no escribas `{"CommandCode-Session-Id": "${sessionId}"}`. No hay interpolación de variables en `headers`; el texto literal es ASCII válido para la API y el proxy lo respetaría, dejando todas las conversaciones con el mismo ID. Deja `{}`.
- **CLI / VS Code / otros clientes:** usa el mismo `Base URL` en cualquier cliente que permita un endpoint compatible con OpenAI. Para modelos Claude (que Command Code solo sirve en `/messages`), configura un proveedor tipo Anthropic apuntando a `http://127.0.0.1:8787/v1`.
- La API key nunca se registra en los logs del proxy; viaja en `Authorization` tal cual la envía el cliente.

## Cómo se elige la sesión

Prioridad, de mayor a menor:

1. **Cabecera nativa válida — pass-through sin inyectar.** Se reconocen todas las que documenta Command Code (comparación sin distinguir mayúsculas):
   `CommandCode-Session-Id`, `x-claude-code-session-id`, `session-id`, `session_id`, `x-session-affinity`, `x-deepseek-harness-session-id`, `agent-session-id`, `x-session-id`.
   Un valor vacío, `null`, `undefined`, mayor de 256 caracteres o con caracteres fuera de ASCII imprimible se considera inválido y se reemplaza por uno derivado si es `CommandCode-Session-Id`.
2. **Pista de sesión en el cuerpo — se reenvía como `CommandCode-Session-Id`.** Campos admitidos: `prompt_cache_key`, `session_id`, `sessionId`, `conversation_id`, `conversationId`, o `metadata.session_id` / `metadata.sessionId` / `metadata.conversation_id` / `metadata.conversationId`. Sirve para aprovechar un identificador estable que el harness ya conozca. Se puede desactivar con `PROXY_USE_BODY_HINTS=0`.
3. **Derivación determinista por conversación.** `copilot-` + 32 caracteres hexadecimales de `SHA-256` (o `HMAC-SHA256` si defines `PROXY_SESSION_SALT`) sobre la siguiente semilla:

   | Endpoint | Semilla | Se ignora deliberadamente |
   | --- | --- | --- |
   | `/chat/completions` | Texto del primer mensaje con `role: "user"` | `system` / `developer`, resto del historial, herramientas, modelo |
   | `/responses` | Texto del primer ítem con `role: "user"` dentro de `input`; si `input` es string, ese texto | `instructions`, ítems `developer` / `system`, ítems posteriores del historial |
   | `/messages` | Texto del primer mensaje con `role: "user"` | `system`, resto del historial |

   El texto se extrae de strings o de bloques: si un bloque tiene `text` se usa tal cual; los bloques no textuales (imágenes, etc.) se serializan de forma estable con claves ordenadas. Varios bloques de texto se unen con `\n`.

4. **Fallback aleatorio.** Si el cuerpo no es JSON válido o no contiene ningún mensaje de usuario explícito, se inyecta `copilot-fallback-<uuid>` para superar igualmente el requisito de sesión; el cuerpo se reenvía sin tocar. La API responderá con su propio error de validación si el cuerpo es inválido.

Solo se inyecta sesión en peticiones `POST` a `/chat/completions`, `/responses` y `/messages`. `GET /models` y `POST /systemone` no la necesitan y no se modifican.

### Estabilidad y compensaciones

- **El prompt de sistema no forma parte de la semilla.** En Copilot ese prompt cambia entre turnos o modos (herramientas, contexto, instrucciones), y si cambiara el hash se rompería la afinidad de caché a mitad de conversación. Al usar solo el primer mensaje de usuario, todos los turnos de una conversación comparten exactamente el mismo ID.
- **Derivación sin estado:** dos conversaciones distintas que empiecen con el primer mensaje idéntico comparten ID derivado. Es inocuo para el requisito de la API; para diferenciarlas de verdad necesitaríamos un identificador que aporte el cliente (cabecera nativa o pista en el cuerpo). Si el harness empieza a enviar `prompt_cache_key` estable por conversación, el proxy lo usará automáticamente.
- **Pista del cuerpo desactivada:** si observas que `prompt_cache_key` cambia cada turno en tu cliente, arranca con `PROXY_USE_BODY_HINTS=0` para volver a la derivación por primer mensaje.
- **Paso a soporte nativo:** si Copilot añade la cabecera, el proxy deja de inyectar sin cambios ni intervención.

## Endpoints y rutas

El proxy acepta tanto rutas con prefijo `/v1/...` como ya prefijadas `/provider/v1/...`, conserva la query string y solo reenvía una lista blanca:

| Ruta local | Upstream | Método |
| --- | --- | --- |
| `/v1/chat/completions` | `https://api.commandcode.ai/provider/v1/chat/completions` | POST |
| `/v1/responses` | `https://api.commandcode.ai/provider/v1/responses` | POST |
| `/v1/messages` | `https://api.commandcode.ai/provider/v1/messages` | POST |
| `/v1/models` | `https://api.commandcode.ai/provider/v1/models` | GET |
| `/v1/systemone` | `https://api.commandcode.ai/provider/v1/systemone` | POST |
| `/__health` (solo local) | — | GET |

Cualquier otra ruta devuelve `404 not_found`; un método incorrecto devuelve `405 method_not_allowed` con `Allow`. El proxy no reenvía a hosts arbitrarios: el origen upstream es fijo (`PROXY_TARGET`).

## Variables de entorno

| Variable | Por defecto | Descripción |
| --- | --- | --- |
| `PROXY_HOST` | `127.0.0.1` | Interfaz local. No lo cambies a `0.0.0.0` salvo que sepas lo que haces: el proxy reenvía la cabecera `Authorization` de quien lo llame. |
| `PROXY_PORT` | `8787` | Puerto local. `0` asigna un puerto efímero (útil en tests). |
| `PROXY_TARGET` | `https://api.commandcode.ai` | Origen upstream. Solo `https://`, salvo `http://` en loopback para pruebas. |
| `PROXY_TARGET_BASE_PATH` | `/provider/v1` | Prefijo de rutas del upstream. |
| `PROXY_MAX_BODY_BYTES` | `33554432` | Tamaño máximo del cuerpo (32 MiB, el límite que documenta Command Code). Por encima responde `413 request_too_large`. |
| `PROXY_UPSTREAM_TIMEOUT_MS` | `180000` | Espera máxima para recibir las cabeceras de respuesta del upstream (`504 upstream_timeout`). Una vez empieza el streaming no hay timeout de inactividad. |
| `PROXY_SESSION_SALT` | vacío | Si lo defines, los IDs derivados usan `HMAC-SHA256` con esa clave. Cámbialo solo si aceptas que las conversaciones nuevas cambien de ID. |
| `PROXY_USE_BODY_HINTS` | `1` | `0` desactiva el uso de `prompt_cache_key` / `session_id` del cuerpo como ID inyectado. |
| `PROXY_RESPONSES_COMPAT` | `1` | `1` elimina de `input` en `/responses` los ítems `tool_search_call` y `tool_search_output` que VS Code agrega y Command Code rechaza. `0` desactiva el filtro y reenvía el cuerpo byte a byte. |
| `PROXY_LOG_LEVEL` | `info` | `silent`, `error`, `info` o `debug`. Los logs van a `stderr` e incluyen método, ruta, estado, duración, estrategia de sesión y un prefijo del ID. Nunca incluyen API keys ni cuerpos. |

Ejemplo: `PROXY_PORT=9000 PROXY_LOG_LEVEL=debug node commandcode-session-proxy.mjs`.

## Operación y robustez

- **Cabeceras hop-by-hop:** se eliminan `connection`, `keep-alive`, `proxy-*`, `te`, `trailer`, `transfer-encoding`, `upgrade` y las cabeceras nombradas en `Connection`. El `content-length` se recalcula con el cuerpo real leído.
- **Cuerpos `Transfer-Encoding: chunked`:** se leen completos y se reenvían con `Content-Length`, sin cabeceras conflictivas.
- **Cancelación:** si el cliente corta la generación, el proxy destruye la petición al upstream para detener el consumo de tokens. Si el upstream aborta a mitad de SSE, la respuesta del cliente se cierra con error en lugar de quedarse colgada.
- **Streaming:** el pipe se hace chunk a chunk; no se almacena la respuesta en búfer.
- **Compresión:** las respuestas `gzip` del upstream se reenvían byte a byte con sus cabeceras originales.
- **Conexiones:** agente HTTP con `keepAlive`; errores de conexión → `502 proxy_upstream_error`; timeout de cabeceras → `504 upstream_timeout`.
- **Compatibilidad `/responses` con VS Code:** cuando VS Code usa BYOK con `"apiType": "responses"` (por ejemplo el agente de Copilot en VS Code), a partir del segundo turno incluye en `input` ítems nativos `tool_search_call` y `tool_search_output`. Command Code los rechaza con `400 invalid_request_error` (`param: input`). El proxy los elimina solo en esas dos variantes, conserva el resto de ítems y propiedades intactos, reserializa el JSON y recalcula `Content-Length`. Si no hay nada que filtrar, el cuerpo se reenvía byte a byte. Se registra `sanitized=tool_search_call+tool_search_output` en el log. El filtro no altera `/chat/completions` ni `/messages` y se puede desactivar con `PROXY_RESPONSES_COMPAT=0`. Nota: esas búsquedas nativas de herramientas no llegan al modelo; si necesitas que el modelo vea las herramientas descubiertas por `tool_search` o tus herramientas MCP en VS Code, usa `"apiType": "completions"` o espera a que Command Code soporte esos ítems.

## Arranque y detención

### Windows: ventana en primer plano (`start-proxy.ps1`)

```powershell
.\start-proxy.ps1

# Si la política de ejecución bloquea el script:
powershell -NoProfile -ExecutionPolicy Bypass -File .\start-proxy.ps1

# Parámetros opcionales:
.\start-proxy.ps1 -Port 8787 -ListenHost 127.0.0.1 -LogLevel debug -NodePath "C:\Program Files\nodejs\node.exe"
```

`start-proxy.ps1` ejecuta Node en la **misma consola** que el script y se queda esperando en primer plano:

- Mientras la ventana esté abierta, el proxy sigue escuchando en `http://127.0.0.1:8787/v1`.
- Al **cerrar la ventana** (o pulsar `Ctrl+C`), Node se detiene con ella.
- No registra tareas programadas, servicios ni procesos en segundo plano.
- Los logs del proxy aparecen en esa misma ventana; para cerrarla sin detenerlo no uses `-NoExit` ni lances Node por separado.

### Opcional: Linux (systemd de usuario)

```bash
mkdir -p ~/.config/systemd/user
cp deploy/commandcode-session-proxy.service ~/.config/systemd/user/
# Edita ExecStart: usa la ruta absoluta de node (`command -v node`) y la ruta real del proyecto.
systemctl --user daemon-reload
systemctl --user enable --now commandcode-session-proxy.service
journalctl --user -u commandcode-session-proxy -f
```

### Opcional: macOS (launchd)

```bash
cp deploy/com.commandcode.copilot-session-proxy.plist ~/Library/LaunchAgents/
# Edita las dos rutas de ProgramArguments (node y commandcode-session-proxy.mjs).
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.commandcode.copilot-session-proxy.plist
launchctl kickstart -k gui/$(id -u)/com.commandcode.copilot-session-proxy
# Desinstalar:
launchctl bootout gui/$(id -u)/com.commandcode.copilot-session-proxy
```

`systemd` no existe en macOS; usa `launchd`. En Windows no se instala ninguna tarea ni servicio: usa `start-proxy.ps1` en una ventana abierta mientras necesites el proxy.

## Pruebas

```bash
npm test
```

Usa el runner nativo `node --test` (Node 18+), sin frameworks. Cubre:

- Derivación estable por primer mensaje en los tres formatos, extracción de bloques de texto, sal/HMAC y fallback.
- Pass-through de las ocho cabeceras nativas, reemplazo de valores inválidos como `null`, pistas del cuerpo y prioridades.
- Cuerpos chunked, cabeceras hop-by-hop, límite de 32 MiB (`413`) y respuestas `gzip`.
- SSE incremental (el primer chunk llega antes de terminar), cancelación del upstream al desconectar el cliente y aborto del upstream sin cuelgues.
- `502` por fallo de conexión y `504` por timeout de cabeceras; ruta `/__health`, lista blanca y métodos.
- Arranque real del ejecutable CLI y respuesta de `/__health`.

## Solución de problemas

| Síntoma | Causa probable | Acción |
| --- | --- | --- |
| `400 session_id_required` | La petición no pasa por el proxy, o el cliente envía un `CommandCode-Session-Id` literal como `${sessionId}` | Revisa que la Base URL sea `http://127.0.0.1:8787/v1`; deja Custom headers vacío; mira la línea de log `session=...` del proxy. |
| `400 invalid_request_error` con `param: input` en `/responses` desde VS Code | VS Code reenvía ítems nativos `tool_search_call` / `tool_search_output` que Command Code no acepta; normalmente ocurre tras la primera ronda de herramientas | Actualiza a v2.0.1+ (filtro `PROXY_RESPONSES_COMPAT=1` activo por defecto) y confirma en el log `sanitized=tool_search_call+tool_search_output`. Como alternativa, usa `"apiType": "completions"` en VS Code. |
| Las herramientas MCP no se ejecutan o no aparecen desde VS Code | VS Code está usando `"apiType": "responses"`: su `tool_search` nativo no se transporta por Command Code y el filtro deja el modelo sin esas herramientas | Cambia el modelo/proveedor en VS Code a `"apiType": "completions"`. En la prueba realizada, MCP solo funcionó con `completions`. |
| `401 Unauthorized` | API key incorrecta o ausente | Verifica la clave `cc_...` en Copilot; el proxy no valida credenciales. |
| `400 invalid_request_error` | Modelo enviado al endpoint equivocado (por ejemplo Claude en `/chat/completions`) | Usa `/chat/completions` o `/responses` para modelos OpenAI/open y `/messages` para Claude. |
| `404 not_found` del proxy | Ruta fuera de la lista blanca o Base URL duplicada (`/v1/v1`) | Usa `http://127.0.0.1:8787/v1` como Base URL. |
| `413 request_too_large` | Cuerpo mayor de 32 MiB | Comprime el historial o reduce imágenes reenviadas; no reintentes el mismo cuerpo. |
| `502 proxy_upstream_error` / `504 upstream_timeout` | Red caída, DNS o upstream lento | Comprueba conectividad con `https://api.commandcode.ai`; el detalle del error indica la causa. |
| El ID de sesión cambia entre turnos en `/responses` | El cliente usa `previous_response_id` y `input` solo trae el turno nuevo, sin `prompt_cache_key` | Usa Wire API `Chat Completions` o habilita un `prompt_cache_key` estable. |
| El puerto 8787 está ocupado | Otro proceso o proxy antiguo | Cambia `PROXY_PORT` y la Base URL, o detén el proceso anterior. |

## Estructura del proyecto

```text
Copilot_Proxy_CMDC/
├── commandcode-session-proxy.mjs   # ejecutable CLI
├── start-proxy.ps1                 # lanzador Windows en primer plano (se detiene al cerrar la ventana)
├── src/
│   ├── config.mjs                  # validación y valores de entorno
│   ├── compat.mjs                  # filtro de ítems no soportados en /responses
│   ├── session-id.mjs              # selección y derivación de sesión
│   └── proxy.mjs                   # servidor HTTP, streaming y errores
├── test/
│   ├── session-id.test.mjs
│   ├── compat.test.mjs
│   ├── config.test.mjs
│   ├── proxy.test.mjs              # integración contra upstream simulado
│   └── cli.test.mjs
├── deploy/
│   ├── commandcode-session-proxy.service
│   └── com.commandcode.copilot-session-proxy.plist
├── CHANGELOG.md
├── package.json
├── LICENSE
└── README.md
```

## Cambios frente al borrador v1

| Punto v1 | Corrección v2 |
| --- | --- |
| `/responses` hasheaba todo `input` (ID cambiaba cada turno) y Python no tenía rama para `input` | Semilla = `instructions` no; primer ítem `role: user` del `input`; Python descartado (solo Node). |
| `Transfer-Encoding: chunked` + `Content-Length` simultáneos → `400`; Python reenviaba cuerpo vacío | Se eliminan cabeceras hop-by-hop y se recalcula `Content-Length`; el chunked se lee completo. |
| El prompt de sistema provocaba cambios de ID; conversaciones con mismo inicio colisionaban | El sistema se excluye de la semilla; colisión solo si el primer mensaje de usuario es idéntico y no hay pista del cliente (documentado). |
| Cliente desconectaba y el upstream seguía generando; upstream abortaba y el cliente quedaba colgado | `res.on('close')` destruye la petición upstream; errores/abortos del upstream destruyen la respuesta del cliente. |
| Lista de cabeceras nativas incompleta (`session_id`, `x-deepseek-harness-session-id`) | Lista completa según la documentación vigente + validación del valor. |
| No se miraban pistas de sesión del cuerpo | Se respetan `prompt_cache_key`, `session_id`, etc. (desactivable). |
| Node no filtraba cabeceras hop-by-hop ni tenía timeout / agente keep-alive | Filtrado, timeouts, `502`/`504`, agente keep-alive y límite de 32 MiB. |
| `750000 + 384000` excedía el contexto de 1.000.000 | Recomendación `616000 + 384000` y `Max Context Window Tokens: 1000000`. |
| Sin health, sin logs de sesión, sin tests, `systemd` en macOS | `/__health`, logs con estrategia/prefijo, suite de tests, lanzador Windows en primer plano (`start-proxy.ps1`, se detiene al cerrar la ventana) y plantillas `systemd`/`launchd`. |
| Variante Python con `GET /models` 501 y gzip corrupto | Se descarta Python; Node es la única implementación soportada. |

## Versionado y releases

- `main` es la rama estable del repositorio; los cambios se trabajan en ramas `feat/*` o `fix/*` y se integran en `main`.
- El versionado sigue [SemVer](https://semver.org/lang/es/) y cada versión publicada lleva su tag `vX.Y.Z` y su GitHub Release.
- Los cambios notables se documentan en [CHANGELOG.md](CHANGELOG.md).
- Versión actual: **v2.0.2** ([release](https://github.com/japr26/Copilot_Proxy_CMDC/releases/tag/v2.0.2)).

## Licencia

[MIT](LICENSE) © 2026 Johan Pérez (japr26).

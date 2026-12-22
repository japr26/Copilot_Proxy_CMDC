# Changelog

Todos los cambios notables de este proyecto se documentan en este archivo.

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el versionado sigue [Semantic Versioning](https://semver.org/lang/es/).

## [Unreleased]

## [2.0.2] - 2026-12-22

### Documentation

- Nota para VS Code: en una prueba con Command Code, las herramientas MCP solo funcionaron con `"apiType": "completions"`; con `"apiType": "responses"`, VS Code depende de `tool_search` nativo, que Command Code no transporta y el filtro de compatibilidad no propaga. Se recomienda `completions` para MCP en VS Code.

## [2.0.1] - 2026-12-22

### Fixed

- Compatibilidad de `/responses` con VS Code: VS Code añade en `input` los ítems nativos `tool_search_call` y `tool_search_output`; Command Code los rechazaba con `400 invalid_request_error` (`param: input`) a partir de la segunda ronda de herramientas. El proxy ahora los elimina antes de reenviar, conserva el resto del payload y recalcula `Content-Length`; se registra `sanitized=...` en el log.
- Nueva variable `PROXY_RESPONSES_COMPAT` (por defecto `1`) para desactivar el filtro y forzar passthrough byte a byte.
- Tests unitarios del filtro y de integración (cuerpo saneado, Content-Length, passthrough sin cambios y modo desactivado).

## [2.0.0] - 2026-12-22

Primera release pública. Consolida el proxy local para inyectar `CommandCode-Session-Id` en peticiones BYOK de GitHub Copilot hacia Command Code Provider API.

### Added

- Proxy HTTP loopback sin dependencias (`Node.js 18+`) para `POST /chat/completions`, `/responses` y `/messages`, más passthrough de `GET /models` y `POST /systemone`.
- Selección de sesión por prioridad: cabeceras nativas válidas (pass-through), pistas del cuerpo (`prompt_cache_key`, `session_id`, etc.), derivación determinista por primer mensaje de usuario y fallback aleatorio solo cuando no hay semilla.
- Soporte de `PROXY_SESSION_SALT` para derivar IDs con `HMAC-SHA256`.
- Streaming SSE incremental con cancelación real de la petición upstream si el cliente corta la respuesta y cierre limpio del cliente si el upstream aborta.
- Reenvío de cuerpos `Transfer-Encoding: chunked` con `Content-Length` recalculado y eliminación de cabeceras hop-by-hop.
- Respuestas `gzip` reenviadas intactas, límite de cuerpo de 32 MiB (`413`), `502` por fallo de conexión y `504` por timeout de cabeceras.
- Endpoint local `GET /__health` y logs por petición con estrategia de sesión y prefijo del ID, sin incluir API keys ni cuerpos.
- Lanzador `start-proxy.ps1` para Windows: arranca el proxy en primer plano en la misma ventana de consola y se detiene al cerrarla o pulsar `Ctrl+C`; no registra tareas ni servicios.
- Plantillas opcionales de despliegue para Linux (`systemd` de usuario) y macOS (`launchd`).
- Suite de 35 pruebas con `node --test`: unitarias de configuración y sesión, integración contra upstream simulado y arranque real del CLI.
- Documentación en español, licencia MIT, `.gitignore`, `.gitattributes` y este changelog.

### Fixed

- El borrador v1 derivaba la sesión de todo `input` en `/responses`, haciendo que el ID cambiara en cada turno; ahora solo usa el primer ítem de usuario.
- El prompt de sistema ya no forma parte de la semilla, evitando cambios de ID por variaciones de modo, herramientas o contexto entre turnos.
- Se reconocen todas las cabeceras de sesión documentadas por Command Code, incluida `session_id` y `x-deepseek-harness-session-id`, y se reemplazan valores inválidos como `null`.
- Los límites recomendados de tokens (`616000` de prompt + `384000` de salida) ya no superan el contexto de `1000000` del modelo.

### Removed

- `deploy/install-windows-task.ps1`: no se instala ninguna tarea programada en Windows; se usa `start-proxy.ps1` en una ventana abierta.
- Variante Python del borrador v1 (tenía fallos en `GET /models`, cuerpos chunked y respuestas gzip); Node.js es la única implementación soportada.

[Unreleased]: https://github.com/japr26/Copilot_Proxy_CMDC/compare/v2.0.2...HEAD
[2.0.2]: https://github.com/japr26/Copilot_Proxy_CMDC/releases/tag/v2.0.2
[2.0.1]: https://github.com/japr26/Copilot_Proxy_CMDC/releases/tag/v2.0.1
[2.0.0]: https://github.com/japr26/Copilot_Proxy_CMDC/releases/tag/v2.0.0

# MAMBA IPTV PRO

Reproductor IPTV para **listas M3U/M3U8** y **cuentas Xtream Codes**. Funciona como web, PWA instalable y APK para teléfono, tablet y **Android TV** (mando D-Pad).

> La app no incluye canales ni contenido: solo reproduce las listas que añadas.

- **Web / PWA:** https://baskettv23.github.io/MambaIptvPro/
- **APK:** https://github.com/baskettv23/MambaIptvPro/releases/latest

## Funciones

- Pestañas Live / Películas / Series / Favoritos / Recientes, buscador instantáneo (ignora acentos y mayúsculas) y categorías con contador.
- Parser M3U por lotes (`tvg-id`, `tvg-name`, `tvg-logo`, `group-title`, `tvg-chno`, `#EXTGRP`, `#EXTVLCOPT`, `url|User-Agent=`).
- Xtream Codes → items separados en live / vod / series (episodios bajo demanda) y exportación a M3U.
- Multi-lista en IndexedDB: activar, renombrar, actualizar, exportar y borrar.
- Reproductor con HLS.js, mpegts.js y nativo; reconexión automática cada 3 s (máx. 8 intentos), barra de progreso en VOD, volumen, mute, PiP, 6 modos de aspecto, pantalla completa y **Abrir en VLC** (`intent://`).
- Control parental con PIN de 4 dígitos y categorías bloqueadas (incluye detección automática de categorías adultas).
- Proxy CORS configurable (`{url}`), buffer HLS, User-Agent (en la APK), EPG XMLTV (`.xml` / `.xml.gz`).
- Copia de seguridad / restauración en JSON.
- Actualizador: lee `version.json` y muestra changelog + enlace a la APK.

### Mando de Android TV

| Tecla | Acción |
|---|---|
| Flechas | Mover el foco |
| OK | Abrir · **mantener OK** = favorito |
| Atrás | Cerrar modal / reproductor / volver |
| Arriba/Abajo (reproductor sin controles) | Canal anterior / siguiente |
| Izq./Der. (VOD sin controles) | −10 s / +10 s |
| Números | Ir al canal por número |
| CH+/CH−, Play/Pausa, ⏩ ⏪ | Soportados |

## Publicar una versión (APK firmada)

1. En **Settings → Secrets and variables → Actions** crea: `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`.
2. Crea y sube un tag:
   ```bash
   git tag -a v1.0.1 -m "Lo nuevo de esta versión"
   git push origin v1.0.1
   ```
3. El workflow `.github/workflows/release.yml` compila con Capacitor, firma, **verifica la firma con apksigner**, publica el release con `MAMBA-IPTV-PRO.apk` y actualiza `version.json` en `main` para que las apps instaladas vean la actualización.

Generar un keystore nuevo:
```bash
keytool -genkeypair -v -keystore mamba.jks -alias mamba -keyalg RSA -keysize 2048 -validity 10000
base64 -w0 mamba.jks   # → KEYSTORE_BASE64
```

## Desarrollo local

```bash
npm ci
npx serve .              # o cualquier servidor estático
npm run sync             # copia la web a www/ y sincroniza Android
cd android && ./gradlew assembleRelease
```

Estructura: `index.html`, `style.css`, `app.js`, `parser.js`, `updater.js`, `sw.js`, `manifest.json`, `version.json`, `capacitor.config.json`, `android/`.

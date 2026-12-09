/*
  jitsi-ndi · proceso principal (Electron)
  Abre la ventana del receptor y ajusta lo necesario para conectarse a un
  servidor Jitsi propio: certificado de prueba en la red local, cabecera
  Origin del servidor y video sin pausas aunque la ventana quede atrás.

  Diseño, investigación y desarrollo: Héctor Cruz Juárez — https://hectorcruz.com.mx
  Colección Alchemy of Meaning.
*/
'use strict'

const path = require('path')
const { app, BrowserWindow, session, ipcMain, powerSaveBlocker, shell } = require('electron')

// Video sin gesto del usuario y sin bajar el ritmo cuando la ventana no tiene foco
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')

// Modo de prueba automática: --prueba-e2e servidor=https://… sala=… segundos=60
// Autoprueba del módulo NDI ya empaquetado: jitsi-ndi.exe --autoprueba
const argsPrueba = process.argv.includes('--prueba-e2e')
  ? Object.fromEntries(process.argv.filter((a) => a.includes('=')).map((a) => a.split(/=(.*)/s).slice(0, 2)))
  : process.argv.includes('--autoprueba') ? { autoprueba: '1' } : null

// Certificados de prueba: solo se aceptan para la red local (IP privadas, localhost y .local).
function esLocal (host) {
  const h = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
  return h === 'localhost' || h.endsWith('.local') || /^127\./.test(h) || /^10\./.test(h) ||
    /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h === '::1'
}
app.on('certificate-error', (evento, _wc, url, _error, _cert, callback) => {
  try {
    if (esLocal(new URL(url).host)) { evento.preventDefault(); callback(true); return }
  } catch (e) { /* URL inválida: se rechaza */ }
  callback(false)
})

// ---------- seguridad ----------
// La página solo puede hablar con el servidor Jitsi que el host escribió al conectar.
// Cualquier otra dirección de internet se bloquea: si alguien lograra meter código en la
// sala, no podría cargar más scripts ni mandar datos a otro lado.
let hostPermitido = null
function hostDe (url) { try { return new URL(url).host.toLowerCase() } catch (e) { return null } }
function esPaginaPropia (frame) {
  try { return !!frame && frame.url.startsWith('file://') && frame.url.split('?')[0].endsWith('/index.html') } catch (e) { return false }
}
// permisos del navegador que el receptor sí usa (entra sin cámara ni micrófono)
const PERMISOS = new Set(['fullscreen', 'clipboard-sanitized-write'])

function crearVentana () {
  session.defaultSession.webRequest.onBeforeRequest((det, cb) => {
    let u
    try { u = new URL(det.url) } catch (e) { return cb({ cancel: true }) }
    if (['file:', 'data:', 'blob:', 'devtools:', 'chrome-extension:'].includes(u.protocol)) return cb({})
    if ((u.protocol === 'https:' || u.protocol === 'wss:') && hostPermitido && u.host.toLowerCase() === hostPermitido) return cb({})
    console.warn('[seguridad] bloqueado:', det.url)
    cb({ cancel: true })
  })
  session.defaultSession.setPermissionRequestHandler((_wc, permiso, cb) => {
    const ok = PERMISOS.has(permiso)
    if (!ok) console.warn('[seguridad] permiso negado:', permiso)
    cb(ok)
  })
  session.defaultSession.setPermissionCheckHandler((_wc, permiso) => PERMISOS.has(permiso))

  // Prosody y el bridge esperan que las conexiones vengan del propio servidor
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['https://*/*', 'wss://*/*'] }, (det, cb) => {
    try {
      const u = new URL(det.url)
      det.requestHeaders.Origin = `https://${u.host}`
    } catch (e) { /* se deja igual */ }
    cb({ requestHeaders: det.requestHeaders })
  })

  const ventana = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: '#0a0a0a',
    title: 'jitsi-ndi',
    autoHideMenuBar: true,
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), // el módulo NDI vive aquí (window.jitsiNdi)
      nodeIntegration: false, // la sala corre como navegador normal: lib-jitsi-meet falla si detecta Node
      contextIsolation: true, // la página no puede tocar el preload ni llegar a Node (cada cuadro se copia: ~1 MB a 360p)
      sandbox: false, // el preload necesita cargar el módulo NDI nativo
      webSecurity: false, // la página es file:// y lib-jitsi-meet pide al servidor sin CORS; lo acota hostPermitido
      backgroundThrottling: false
    }
  })
  // los enlaces (p. ej. landscape.com.mx) se abren en el navegador, no dentro de la app
  ventana.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  // la ventana nunca sale de index.html
  ventana.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault()
  })
  ventana.webContents.on('will-attach-webview', (e) => e.preventDefault())
  ventana.loadFile(path.join(__dirname, 'index.html'), argsPrueba ? { query: argsPrueba } : undefined)
  if (argsPrueba) {
    ventana.webContents.on('console-message', (...a) => {
      const e = a[0] && a[0].message !== undefined ? a[0] : { message: a[2] }
      console.log('[ventana]', e.message)
    })
  }
}

ipcMain.on('salir', (e, codigo) => {
  if (!esPaginaPropia(e.senderFrame)) return
  app.exit(Number(codigo) || 0)
})
ipcMain.on('servidor', (e, url) => {
  if (!esPaginaPropia(e.senderFrame)) return
  const h = /^https:\/\//.test(String(url)) ? hostDe(url) : null
  if (h) { hostPermitido = h; console.log('[seguridad] servidor permitido:', h) }
})
ipcMain.on('ventana', (e, accion) => {
  if (!esPaginaPropia(e.senderFrame)) return
  const v = BrowserWindow.fromWebContents(e.sender)
  if (!v) return
  if (accion === 'ocultar') v.hide()
  if (accion === 'mostrar') v.show()
})

app.whenReady().then(() => {
  powerSaveBlocker.start('prevent-app-suspension') // que Windows no duerma la app a media función
  crearVentana()
})
app.on('window-all-closed', () => app.quit())

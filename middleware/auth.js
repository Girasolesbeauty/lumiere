const jwt = require('jsonwebtoken');
const negocios = require('../lib/negocios');
const { enNegocio } = require('../lib/contexto');
const llaves = require('../lib/llaves');

// Exige haber iniciado sesion para usar el sistema. Al entrar, el servidor entrega una
// "llave" (token) y desde ahora cada pedido tiene que traerla; sin ella no se ve ningun dato.
// Quedan libres solo el inicio de sesion y el portal de clientes (que tiene su propia llave).
function rutaLibre(req) {
  if (req.method === 'OPTIONS') return true;
  const p = req.path;
  if (p === '/auth/login' || p === '/auth/registro' || p === '/auth/canje') return true;
  if (p === '/pagos/webhook') return true; // avisos de Mercado Pago (se verifican por la firma y consultando a Mercado Pago)
  if (p === '/portal' || p.startsWith('/portal/')) return true;
  if (p === '/legal' || p === '/legal/') return true; // los terminos se pueden leer sin sesion
  if (p.startsWith('/reservas-publica/')) return true; // la pagina de reservas de canchas la ve cualquiera
  if (p.startsWith('/tienda-publica/') || p === '/tienda-dominio') return true; // la tienda web la ve cualquiera (el negocio sale de la direccion)
  return false;
}

// Quien hace el pedido y desde donde, para el registro automatico de movimientos de stock
// (la base de datos lo anota sola en cada cambio, ver lib/stockRegistro.js). Las consultas
// (GET) no cambian stock: se anotan juntas para no repetir el aviso a la base en cada pedido.
function quienDe(req) {
  const id = req.usuario && req.usuario.id != null ? req.usuario.id : '';
  const ruta = req.method === 'GET' ? 'GET' : (req.method + ' ' + (req.originalUrl || req.path || '').split('?')[0]).slice(0, 200);
  return id + '|' + ruta;
}

module.exports = function exigirSesion(req, res, next) {
  if (rutaLibre(req)) return next();
  const cab = req.headers.authorization || '';
  const token = cab.startsWith('Bearer ') ? cab.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Iniciá sesión para continuar', sesion: true });
  // Llave de solo lectura (ver lib/llaves.js): entra como el dueño pero solo para consultar
  if (llaves.esLlave(token)) {
    return llaves.buscar(token).then((ll) => {
      if (!ll) return res.status(401).json({ error: 'La llave no es válida o fue desactivada', sesion: true });
      const ok = llaves.rutaPermitida(req.method, req.path);
      llaves.registrar(ll, req.method, req.originalUrl || req.path, ok);
      if (!ok) return res.status(403).json({ error: 'Esta llave es de solo lectura: no puede cargar, modificar ni ver esta sección', solo_lectura: true });
      return negocios.negocioPorId(ll.negocio_id).then((neg) => {
        if (!neg) return res.status(401).json({ error: 'La llave no es válida', sesion: true });
        req.negocio = neg;
        req.usuario = { id: 0, rol: 'jefe', rol_id: 1, neg: neg.id, nombre: 'Llave: ' + ll.nombre, solo_lectura: true, llave_id: ll.id };
        enNegocio({ id: neg.id, schema: neg.schema, quien: quienDe(req) }, next);
      });
    }).catch((e) => { console.error('[llave]', e.message); res.status(500).json({ error: 'No se pudo verificar la llave' }); });
  }
  let datos;
  try {
    datos = jwt.verify(token, process.env.JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ error: 'Tu sesión venció. Volvé a iniciar sesión.', sesion: true });
  }
  if (datos.tipo === 'cliente') return res.status(401).json({ error: 'Iniciá sesión para continuar', sesion: true });
  req.usuario = datos;
  // La llave dice de que negocio es (las llaves anteriores a multi-negocio son del negocio 1).
  // Todo lo que sigue en este pedido lee y escribe solo en el cajon de ese negocio.
  negocios.negocioPorId(datos.neg || 1).then((neg) => {
    if (!neg) return res.status(401).json({ error: 'Iniciá sesión para continuar', sesion: true });
    req.negocio = neg;
    const estado = negocios.resumen(neg).estado;
    if (estado === 'suspendido') return res.status(403).json({ error: 'La cuenta de este negocio está suspendida. Escribinos a hola@sistemalumiere.com', suspendido: true });
    // Prueba gratis terminada: se puede entrar y ver todo, pero no cargar ni modificar nada
    if (estado === 'vencido' && req.method !== 'GET' && req.path !== '/auth/terminos/aceptar' && !req.path.startsWith('/pagos/')) {
      return res.status(402).json({ error: 'Tu prueba gratis terminó. Podés seguir viendo tus datos; para volver a cargar y vender hay que activar la cuenta. Escribinos a hola@sistemalumiere.com', prueba_vencida: true });
    }
    enNegocio({ id: neg.id, schema: neg.schema, quien: quienDe(req) }, next);
  }).catch((e) => {
    console.error('[sesion] no se pudo leer el negocio:', e.message);
    res.status(500).json({ error: 'No pudimos abrir tu negocio. Probá de nuevo en un momento.' });
  });
};

module.exports.rutaLibre = rutaLibre;

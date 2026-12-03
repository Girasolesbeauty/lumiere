// Mensajes automaticos de las agendas por WhatsApp oficial: consultorio (recordatorios y "volver a sacar
// turno") y canchas (recordatorios de las reservas). Cada 15 minutos revisa los negocios con esos modulos y
// el envio automatico activado (cuenta propia o servicio de Lumiere); cada turno recibe un solo recordatorio.
const negocios = require('../lib/negocios');
const { enNegocio } = require('../lib/contexto');
const modulos = require('../lib/modulos');
const { enviarAutomaticos } = require('../routes/consultorio');
const canchas = require('../routes/canchas');

const CADA_MS = 15 * 60 * 1000;

async function revisar() {
  let lista = [];
  try { lista = await negocios.listarNegocios(); }
  catch (e) { lista = [negocios.ORIGINAL]; }
  for (const n of lista) {
    if (n.estado === 'suspendido') continue;
    await enNegocio({ id: n.id, schema: n.schema }, async () => {
      try {
        const m = await modulos.leer();
        if (m.consultorio) {
          const r = await enviarAutomaticos(n);
          if (r.enviados || r.fallidos || r.volver) console.log(`[consultorio] ${n.nombre}: ${r.enviados} recordatorios enviados, ${r.fallidos} con error, ${r.volver} "volver a sacar turno"`);
        }
        if (m.canchas) {
          const r = await canchas.enviarAutomaticos(n);
          if (r.enviados || r.fallidos) console.log(`[canchas] ${n.nombre}: ${r.enviados} recordatorios enviados, ${r.fallidos} con error`);
        }
      } catch (e) { console.error('[consultorio] mensajes automaticos:', e.message); }
    });
  }
}

function iniciar() {
  setTimeout(revisar, 90 * 1000);
  setInterval(revisar, CADA_MS);
}

module.exports = { iniciar, revisar };

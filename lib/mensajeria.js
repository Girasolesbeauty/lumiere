// Con que cuenta de WhatsApp se mandan los recordatorios automaticos de una agenda (consultorio, canchas).
//   'toque':      no se manda nada solo (la persona toca Enviar y sale desde su WhatsApp)
//   'automatico': con la cuenta de WhatsApp Business oficial del propio negocio (token, numero y plantilla suyos)
//   'lumiere':    con el numero de Lumiere (servicio que se contrata por mes). Lo activa el panel de la
//                 plataforma en cada negocio (negocios.wa_servicio) y usa las variables de entorno:
//                 WA_LUMIERE_TOKEN, WA_LUMIERE_PHONE_ID, WA_LUMIERE_PLANTILLA (recordatorio_turno), WA_LUMIERE_IDIOMA (es_AR)
const servicioListo = () => !!(process.env.WA_LUMIERE_TOKEN && process.env.WA_LUMIERE_PHONE_ID);
const servicioContratado = (negocio) => !!(negocio && negocio.wa_servicio);

// Devuelve { token, phoneId, plantilla, idioma } o null si con esa configuracion no se manda nada solo
function cuenta(cfg, negocio) {
  if (!cfg) return null;
  if (cfg.modo_mensajes === 'lumiere') {
    if (!servicioContratado(negocio) || !servicioListo()) return null;
    return { token: process.env.WA_LUMIERE_TOKEN, phoneId: process.env.WA_LUMIERE_PHONE_ID,
      plantilla: process.env.WA_LUMIERE_PLANTILLA || 'recordatorio_turno', idioma: process.env.WA_LUMIERE_IDIOMA || 'es_AR' };
  }
  if (cfg.modo_mensajes === 'automatico' && cfg.wa_token && cfg.wa_phone_id && cfg.wa_plantilla_recordatorio) {
    return { token: cfg.wa_token, phoneId: cfg.wa_phone_id, plantilla: cfg.wa_plantilla_recordatorio, idioma: cfg.wa_idioma || 'es_AR' };
  }
  return null;
}

// Lo que la pantalla necesita saber del servicio de Lumiere para este negocio
function estadoServicio(negocio) {
  return { contratado: servicioContratado(negocio), disponible: servicioListo() };
}

module.exports = { cuenta, estadoServicio, servicioListo, servicioContratado };

// Registro automatico de movimientos de stock (la "libreta" de cada producto).
// Lo hace la base de datos misma (un trigger de Postgres): CADA vez que cambia el stock de un
// local, sea por una venta, una anulacion, una orden de ingreso, un ajuste, un traspaso o lo que
// sea, queda anotado cuanto habia, cuanto quedo, quien lo hizo y desde que parte del sistema.
// Asi no depende de que cada pantalla se acuerde de anotarlo: si el stock cambio, esta anotado.
// Sirve para descartar errores del sistema y para ver diferencias que no tienen explicacion.
//
// Ademas mantiene "stock" (el total) siempre igual a la suma de los dos locales: antes algunas
// partes lo calculaban distinto y el total se iba desfasando del stock real de cada local.
const pool = require('../config/database');
const { porNegocio } = require('./contexto');

const listo = porNegocio(false);
let enCurso = new Map();

const SQL = `
CREATE TABLE IF NOT EXISTS stock_movimientos (
  id BIGSERIAL PRIMARY KEY,
  producto_id INTEGER NOT NULL,
  variante_id INTEGER,
  local_id SMALLINT NOT NULL,
  antes INTEGER,
  despues INTEGER,
  diferencia INTEGER NOT NULL,
  usuario_id INTEGER,
  ruta TEXT,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS stock_movimientos_prod_idx ON stock_movimientos (producto_id, creado_en DESC);
CREATE INDEX IF NOT EXISTS stock_movimientos_fecha_idx ON stock_movimientos (creado_en DESC);

CREATE OR REPLACE FUNCTION lumiere_stock_total() RETURNS trigger AS $f$
BEGIN
  -- Producto cargado solo con el total (sin stock por local): ese total va al local 1
  IF NEW.stock_rg IS NULL AND NEW.stock_ush IS NULL AND COALESCE(NEW.stock, 0) <> 0 THEN NEW.stock_rg := NEW.stock; END IF;
  NEW.stock := COALESCE(NEW.stock_rg, 0) + COALESCE(NEW.stock_ush, 0);
  RETURN NEW;
END $f$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION lumiere_stock_registrar() RETURNS trigger AS $f$
DECLARE
  q TEXT := COALESCE(current_setting('lumiere.quien', true), '');
  uid INTEGER := CASE WHEN split_part(q, '|', 1) ~ '^[0-9]{1,9}$' THEN split_part(q, '|', 1)::INTEGER END;
  ruta TEXT := NULLIF(substr(q, length(split_part(q, '|', 1)) + 2), '');
  prod INTEGER;
  vari INTEGER;
  rg0 INTEGER := 0; ush0 INTEGER := 0;
BEGIN
  -- Si anotar falla por lo que sea, el cambio de stock sigue igual (nunca frena una venta)
  BEGIN
  IF TG_TABLE_NAME = 'producto_variantes' THEN prod := NEW.producto_id; vari := NEW.id; ELSE prod := NEW.id; vari := NULL; END IF;
  IF TG_OP = 'UPDATE' THEN rg0 := COALESCE(OLD.stock_rg, 0); ush0 := COALESCE(OLD.stock_ush, 0); END IF;
  IF COALESCE(NEW.stock_rg, 0) <> rg0 THEN
    EXECUTE format('INSERT INTO %I.stock_movimientos (producto_id, variante_id, local_id, antes, despues, diferencia, usuario_id, ruta) VALUES ($1,$2,1,$3,$4,$5,$6,$7)', TG_TABLE_SCHEMA)
      USING prod, vari, rg0, COALESCE(NEW.stock_rg, 0), COALESCE(NEW.stock_rg, 0) - rg0, uid, COALESCE(ruta, CASE WHEN TG_OP = 'INSERT' THEN 'ALTA' ELSE 'SISTEMA' END);
  END IF;
  IF COALESCE(NEW.stock_ush, 0) <> ush0 THEN
    EXECUTE format('INSERT INTO %I.stock_movimientos (producto_id, variante_id, local_id, antes, despues, diferencia, usuario_id, ruta) VALUES ($1,$2,2,$3,$4,$5,$6,$7)', TG_TABLE_SCHEMA)
      USING prod, vari, ush0, COALESCE(NEW.stock_ush, 0), COALESCE(NEW.stock_ush, 0) - ush0, uid, COALESCE(ruta, CASE WHEN TG_OP = 'INSERT' THEN 'ALTA' ELSE 'SISTEMA' END);
  END IF;
  EXCEPTION WHEN OTHERS THEN RAISE WARNING 'stock_movimientos: %', SQLERRM;
  END;
  RETURN NULL;
END $f$ LANGUAGE plpgsql;
`;

async function crearTrigger(db, tabla, nombre, cuando, funcion) {
  const ya = (await db.query(`SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE t.tgname = $1 AND c.oid = to_regclass($2)`, [nombre, tabla])).rows.length;
  if (!ya) await db.query(`CREATE TRIGGER ${nombre} ${cuando} ON ${tabla} FOR EACH ROW EXECUTE FUNCTION ${funcion}()`);
}

async function preparar() {
  const hayProductos = (await pool.query(`SELECT to_regclass('productos') AS t, to_regclass('producto_variantes') AS v`)).rows[0];
  if (!hayProductos.t) return;
  await pool.query(SQL);
  await crearTrigger(pool, 'productos', 'lumiere_stock_total_trg', 'BEFORE INSERT OR UPDATE', 'lumiere_stock_total');
  await crearTrigger(pool, 'productos', 'lumiere_stock_registro_trg', 'AFTER INSERT OR UPDATE OF stock_rg, stock_ush', 'lumiere_stock_registrar');
  if (hayProductos.v) await crearTrigger(pool, 'producto_variantes', 'lumiere_stock_registro_var_trg', 'AFTER INSERT OR UPDATE OF stock_rg, stock_ush', 'lumiere_stock_registrar');
  // El total que ya estaba desfasado se corrige una vez (no cambia el stock de ningun local).
  // Antes se guarda una copia de los totales viejos por si hace falta mirarlos.
  // Productos muy viejos que solo tenian el total (sin stock por local): ese total pasa al local 1.
  const ya = (await pool.query(`SELECT to_regclass('stock_total_anterior') AS t`)).rows[0].t;
  if (!ya) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // Lo hace el sistema (no la persona que justo abrio la pagina)
      await c.query("SELECT set_config('lumiere.quien', '|SISTEMA', true)");
      await c.query(`CREATE TABLE IF NOT EXISTS stock_total_anterior AS SELECT id AS producto_id, stock, stock_rg, stock_ush, NOW() AS guardado_en FROM productos
      WHERE stock IS DISTINCT FROM COALESCE(stock_rg, 0) + COALESCE(stock_ush, 0)`);
      await c.query(`UPDATE productos SET stock_rg = stock WHERE stock_rg IS NULL AND stock_ush IS NULL AND COALESCE(stock, 0) <> 0`);
      await c.query(`UPDATE productos SET stock = COALESCE(stock_rg, 0) + COALESCE(stock_ush, 0) WHERE stock IS DISTINCT FROM COALESCE(stock_rg, 0) + COALESCE(stock_ush, 0)`);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }
}

// Middleware: la primera vez de cada negocio deja todo listo (despues no hace nada)
async function asegurar(req, res, next) {
  if (listo.get()) return next();
  try {
    const { schemaActual } = require('./contexto');
    const k = schemaActual();
    if (!enCurso.has(k)) enCurso.set(k, preparar().finally(() => enCurso.delete(k)));
    await enCurso.get(k);
    listo.set(true);
  } catch (e) { console.error('[stock registro]', e.message); }
  next();
}

module.exports = { asegurar, preparar };

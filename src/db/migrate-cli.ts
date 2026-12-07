import { PgDb } from "./db.js";
import { migrate } from "./migrate.js";

import { cleanSecret } from "../config.js";
const url = cleanSecret(process.env.DATABASE_URL);
if (!url) { console.error("Defina DATABASE_URL"); process.exit(1); }
const db = new PgDb(url);
migrate(db)
  .then((a) => { console.log(a.length ? "Migrações aplicadas: " + a.join(", ") : "Banco já está atualizado."); })
  .catch((e) => { console.error("Falha na migração:", e); process.exitCode = 1; })
  .finally(() => db.close());

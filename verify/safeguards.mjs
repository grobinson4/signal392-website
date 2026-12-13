import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

// Keys never enter SQLite. Row tokens support equality joins, while the AEAD
// binds the ciphertext to its table and key (or report sequence number).
export function scratchCipher() {
  const key = randomBytes(32),
    indexKey = randomBytes(32);
  let counter = 0n,
    disposed = false;
  function active() {
    if (disposed) throw Error('KEY_DISPOSED');
  }
  return {
    token(domain, value) {
      active();
      return createHmac('sha256', indexKey)
        .update(domain + '\0')
        .update(value)
        .digest('hex');
    },
    seal(context, text) {
      active();
      const nonce = Buffer.alloc(12);
      nonce.writeBigUInt64BE(counter++, 4);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(context));
      return Buffer.concat([nonce, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
    },
    open(context, data) {
      active();
      if (data.length < 28) throw Error('INVALID_CIPHERTEXT');
      const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12), { authTagLength: 16 });
      cipher.setAAD(Buffer.from(context));
      cipher.setAuthTag(data.subarray(-16));
      return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString('utf8');
    },
    dispose() {
      key.fill(0);
      indexKey.fill(0);
      disposed = true;
    },
  };
}

async function one(run, query, code) {
  let count = 0,
    result;
  await run(query, (row) => {
    count++;
    result = row;
  });
  if (count !== 1 || !result) throw Error(code);
  return result;
}

export async function verifyIsolation(run, kind) {
  const sql =
    kind === 'postgres'
      ? "SELECT current_setting('transaction_isolation'),current_setting('transaction_read_only')"
      : 'SELECT transaction_isolation_level,@@TRANCOUNT,XACT_STATE() FROM sys.dm_exec_sessions WHERE session_id=@@SPID';
  const row = await one(run, sql, 'SNAPSHOT_REQUIRED');
  if (
    kind === 'postgres'
      ? row[0] !== 'repeatable read' || row[1] !== 'on'
      : Number(row[0]) !== 5 || row[1] !== 1 || row[2] !== 1
  )
    throw Error('SNAPSHOT_REQUIRED');
}

export async function verifyPermissions(run, kind, relation) {
  const { schema, table } = relation;
  if (![schema, table].every((s) => /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(s)))
    throw Error('INVALID_RELATION');
  const obj =
    kind === 'postgres' ? '"' + schema + '"."' + table + '"' : '[' + schema + '].[' + table + ']';
  const sql =
    kind === 'postgres'
      ? `
    SELECT CASE WHEN pg_catalog.has_table_privilege(oid,'SELECT')
      AND NOT pg_catalog.has_table_privilege(oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT pg_catalog.has_any_column_privilege(oid,'INSERT,UPDATE,REFERENCES')
      AND NOT pg_catalog.has_schema_privilege(relnamespace,'CREATE')
      AND NOT pg_catalog.row_security_active(oid)
      AND NOT pg_catalog.pg_has_role(relowner,'USAGE')
      AND NOT pg_catalog.has_table_privilege(oid,'SELECT WITH GRANT OPTION')
      THEN 1 ELSE 0 END FROM pg_catalog.pg_class
      WHERE oid=pg_catalog.to_regclass('${obj}') AND relkind IN ('r','p','v','m')`
      : `SELECT CASE WHEN HAS_PERMS_BY_NAME(N'${obj}',N'OBJECT',N'SELECT')=1
      AND IS_SRVROLEMEMBER('sysadmin')=0 AND IS_MEMBER('db_owner')=0
      AND HAS_PERMS_BY_NAME(DB_NAME(),'DATABASE','CONTROL')=0
      AND HAS_PERMS_BY_NAME(N'${schema}','SCHEMA','ALTER')=0
      AND NOT EXISTS (SELECT 1 FROM sys.fn_my_permissions(N'${obj}',N'OBJECT')
                      WHERE permission_name <> 'SELECT')
      THEN 1 ELSE 0 END`;
  const [allowed] = await one(run, sql, 'SELECT_ONLY_REQUIRED');
  if (allowed !== 1) throw Error('SELECT_ONLY_REQUIRED');
}

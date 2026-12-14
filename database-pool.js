const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { parse } = require('pg-connection-string');

function createSupabasePool(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) {
    throw new Error('Falta DATABASE_URL para conectar con Supabase.');
  }

  const certificatePath = process.env.SUPABASE_SSL_CERT
    ? path.resolve(process.cwd(), process.env.SUPABASE_SSL_CERT)
    : path.join(__dirname, 'supabase-ca.crt');
  let ca;

  try {
    ca = process.env.SUPABASE_SSL_CA || fs.readFileSync(certificatePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(
        `No se encontró el certificado raíz de Supabase (${certificatePath}). ` +
        'Descárgalo desde Database Settings > SSL Configuration y configura SUPABASE_SSL_CERT.'
      );
    }
    throw error;
  }

  let certificate;
  try {
    certificate = new (require('node:crypto').X509Certificate)(ca);
  } catch (error) {
    throw new Error(`El certificado indicado por SUPABASE_SSL_CERT no es válido: ${error.message}`);
  }
  if (!certificate.ca) {
    throw new Error('SUPABASE_SSL_CERT debe apuntar al certificado raíz CA descargado desde Supabase.');
  }

  const config = parse(connectionString);
  return new Pool({
    ...config,
    ssl: {
      ca,
      rejectUnauthorized: true
    }
  });
}

module.exports = { createSupabasePool };

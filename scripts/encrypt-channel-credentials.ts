/**
 * Cifra (o re-cifra tras rotar la clave) los secretos de `channels.credentials` (B5).
 *
 * Uso:
 *   DATABASE_URL=... CHANNEL_CREDENTIALS_KEY=... npx tsx scripts/encrypt-channel-credentials.ts          # dry-run
 *   DATABASE_URL=... CHANNEL_CREDENTIALS_KEY=... npx tsx scripts/encrypt-channel-credentials.ts --apply  # escribe
 *
 * Rotación: CHANNEL_CREDENTIALS_KEY=<nueva> CHANNEL_CREDENTIALS_KEY_PREVIOUS=<anterior> ... --apply
 * (después del deploy con ambas claves; cuando termine, quitar la anterior del entorno).
 *
 * Idempotente: solo toca filas con secretos en claro o cifrados con otra clave. Usa un PrismaClient
 * sin el middleware de la app, así lee y escribe el valor tal como está en la BD.
 * Nunca imprime secretos: solo ids de canal y conteos.
 */
import { PrismaClient, Prisma } from '@prisma/client';
import { CredentialsCipher } from '../apps/api/src/common/crypto/credentials-cipher';

async function main(): Promise<number> {
  const apply = process.argv.includes('--apply');
  const cipher = CredentialsCipher.fromEnv(process.env);
  if (!cipher.enabled) {
    console.error('CHANNEL_CREDENTIALS_KEY no está definida: nada que hacer.');
    return 1;
  }

  const prisma = new PrismaClient();
  try {
    const channels = await prisma.channel.findMany({ select: { id: true, credentials: true } });
    const pending = channels.filter((c) => cipher.needsReencryption(c.credentials));
    console.log(
      `${channels.length} canales · ${pending.length} con secretos por cifrar${apply ? '' : ' (dry-run)'}`,
    );
    for (const ch of pending) {
      const plain = cipher.decryptSecrets(ch.credentials);
      const encrypted = cipher.encryptSecrets(plain);
      if (apply) {
        await prisma.channel.update({
          where: { id: ch.id },
          data: { credentials: encrypted as unknown as Prisma.InputJsonValue },
        });
      }
      console.log(`  ${apply ? 'cifrado' : 'pendiente'}: ${ch.id}`);
    }
    if (!apply && pending.length > 0) console.log('Corre de nuevo con --apply para escribir.');
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`encrypt-channel-credentials falló: ${(error as Error).message}`);
    process.exit(1);
  });

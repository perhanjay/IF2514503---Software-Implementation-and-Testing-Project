import prisma from '../config/prisma.js';

/**
 * Atomically creates a verified permanent AUDIO_ENGINEER user, initializes their
 * wallet with 5 welcome tokens, records the +5 WELCOME_GRANT transaction, and
 * optionally attaches an external AuthAccount (for future OAuth sign-ups).
 */
export async function createVerifiedUserWithWelcomeGrant(
  clientOrTx = prisma,
  {
    name,
    email,
    passwordHash = null,
    emailVerifiedAt = new Date(),
    authAccount = null
  }
) {
  /** Create the user, wallet, welcome ledger entry, and optional provider link together. */
  const execute = async (tx) => {
    const user = await tx.user.create({
      data: {
        name,
        email,
        passwordHash,
        emailVerifiedAt,
        role: 'AUDIO_ENGINEER'
      }
    });

    // Keep the starter wallet and welcome ledger entry in the identity transaction.
    const wallet = await tx.wallet.create({
      data: {
        userId: user.id,
        balance: 5
      }
    });

    await tx.tokenTransaction.create({
      data: {
        userId: user.id,
        walletId: wallet.id,
        amount: 5,
        type: 'WELCOME_GRANT',
        description: 'Bonus Token Selamat Datang Pengguna Baru'
      }
    });

    let createdAuthAccount = null;
    if (authAccount?.provider && authAccount?.providerAccountId) {
      createdAuthAccount = await tx.authAccount.create({
        data: {
          userId: user.id,
          provider: authAccount.provider,
          providerAccountId: authAccount.providerAccountId
        }
      });
    }

    return { user, wallet, authAccount: createdAuthAccount };
  };

  if (typeof clientOrTx?.$transaction === 'function') {
    return clientOrTx.$transaction(execute);
  }
  return execute(clientOrTx);
}

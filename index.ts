import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  AddressLookupTableAccount,
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type BlockhashWithExpiryBlockHeight,
} from "@solana/web3.js";

export async function retryTxn(
  transaction: VersionedTransaction,
  blockhashContext: BlockhashWithExpiryBlockHeight,
  connection: Connection
) {
  const { lastValidBlockHeight } = blockhashContext;
  let blockheight = await connection.getBlockHeight();
  let txn = "";
  while (blockheight < lastValidBlockHeight) {
    txn = await connection.sendRawTransaction(transaction.serialize(), {
      skipPreflight: true,
      maxRetries: 0,
    });
    await new Promise((r) => setTimeout(r, 1000));
    const status = await connection
      .getSignatureStatuses([txn])
      .then((s) => s.value[0]);
    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    ) {
      if (status.err) {
        const error =
          typeof status.err === "string"
            ? status.err
            : JSON.stringify(status.err);
        throw new Error(error);
      } else {
        return txn;
      }
    }
    blockheight = await connection.getBlockHeight();
  }
  throw new Error(`Failed to confirm transaction : ${txn}`);
}

const rpcCall = async (
  connection: Connection,
  method: string,
  params: Object
) => {
  return fetch(connection.rpcEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
};

const deserializeInstruction = (instruction: any) => {
  return new TransactionInstruction({
    programId: new PublicKey(instruction.programId),
    keys: instruction.accounts.map((key: any) => ({
      pubkey: new PublicKey(key.pubkey),
      isSigner: key.isSigner,
      isWritable: key.isWritable,
    })),
    data: Buffer.from(instruction.data, "base64"),
  });
};

const getAddressLookupTableAccounts = async (
  keys: string[],
  connection: Connection
): Promise<AddressLookupTableAccount[]> => {
  const addressLookupTableAccountInfos =
    await connection.getMultipleAccountsInfo(
      keys.map((key) => new PublicKey(key))
    );

  return addressLookupTableAccountInfos.reduce((acc, accountInfo, index) => {
    const addressLookupTableAddress = keys[index]!;
    if (accountInfo) {
      const addressLookupTableAccount = new AddressLookupTableAccount({
        key: new PublicKey(addressLookupTableAddress),
        state: AddressLookupTableAccount.deserialize(accountInfo.data),
      });
      acc.push(addressLookupTableAccount);
    }

    return acc;
  }, new Array<AddressLookupTableAccount>());
};

const main = async () => {
  const connection = new Connection("http://127.0.0.1:8899", "confirmed");
  const usdcMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const slerfMint = "9999FVbjHioTcoJpoBiSjpxHW6xEn3witVuXKqBh2RFQ";

  const keypair = Keypair.generate();

  const lamports = 100 * 10 ** 9;
  const tokenAmount = 10000 * 10 ** 6;

  const promises: Array<Promise<Response>> = [];

  const call1 = rpcCall(connection, "surfnet_setAccount", [
    keypair.publicKey,
    {
      lamports,
    },
  ]);

  const call2 = rpcCall(connection, "surfnet_setTokenAccount", [
    keypair.publicKey,
    usdcMint,
    {
      amount: tokenAmount,
    },
    TOKEN_PROGRAM_ID,
  ]);
  
  promises.push(call1, call2);

  await Promise.all(promises);

  const quoteResponse = await (
    await fetch(
      `https://lite-api.jup.ag/swap/v1/quote?inputMint=${usdcMint}&outputMint=${slerfMint}&amount=100000000&slippageBps=50&restrictIntermediateTokens=true`
    )
  ).json();

  const instructions: any = await (
    await fetch("https://lite-api.jup.ag/swap/v1/swap-instructions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        quoteResponse,
        userPublicKey: keypair.publicKey,
      }),
    })
  ).json();

  if (instructions.error) {
    throw new Error("Failed to get swap instructions: " + instructions.error);
  }

  const {
    tokenLedgerInstruction, // If you are using `useTokenLedger = true`.
    computeBudgetInstructions, // The necessary instructions to setup the compute budget.
    setupInstructions, // Setup missing ATA for the users.
    swapInstruction: swapInstructionPayload, // The actual swap instruction.
    cleanupInstruction, // Unwrap the SOL if `wrapAndUnwrapSol = true`.
    addressLookupTableAddresses, // The lookup table addresses that you can use if you are using versioned transaction.
  } = instructions;

  const addressLookupTableAccounts: AddressLookupTableAccount[] = [];

  addressLookupTableAccounts.push(
    ...(await getAddressLookupTableAccounts(
      addressLookupTableAddresses,
      connection
    ))
  );

  const blockhashContext = await connection.getLatestBlockhash("confirmed");

  const messageV0 = new TransactionMessage({
    payerKey: keypair.publicKey,
    recentBlockhash: blockhashContext.blockhash,
    instructions: [
      ...setupInstructions.map(deserializeInstruction),
      deserializeInstruction(swapInstructionPayload),
      //   deserializeInstruction(cleanupInstruction),
    ],
  }).compileToV0Message(addressLookupTableAccounts);
  const transaction = new VersionedTransaction(messageV0);

  transaction.sign([keypair]);

  const signature = await retryTxn(transaction, blockhashContext, connection);
  console.log(signature);
};

main();

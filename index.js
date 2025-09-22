import { Telegraf } from "telegraf";
import { ethers, JsonRpcProvider, Contract } from "ethers";
import fetch from "node-fetch";
import dotenv from "dotenv";
dotenv.config();

// === CONFIG ===
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const INFURA_KEY = process.env.INFURA_KEY;
const ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY;

const PROVIDER_URL = `https://mainnet.infura.io/v3/${INFURA_KEY}`;
const provider = new JsonRpcProvider(PROVIDER_URL);

const ERC20_ABI = [
  "function totalSupply() view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
];

const MULTISENDERS = new Set([
  "0xd152f549545093347a162dce210e7293f1452150".toLowerCase(), // Disperse.app
]);

function excluded(token) {
  return new Set([
    "0x0000000000000000000000000000000000000000",
    "0x000000000000000000000000000000000000dead",
    token.toLowerCase(),
    "0x1111111254eeb25477b68fb85ed929f73a960582",
    "0x7a250d5630b4cf539739df2c5dacb4c659f2488d", // Uniswap
  ]);
}

async function getCreationDetails(address) {
  const url = `https://api.etherscan.io/api?module=contract&action=getcontractcreation&contractaddresses=${address}&apikey=${ETHERSCAN_API_KEY}`;
  const res = await fetch(url);
  const data = await res.json();
  if (data.status === "1" && data.result.length > 0) {
    return {
      block: parseInt(data.result[0].blockNumber, 10),
      creator: data.result[0].contractCreator.toLowerCase(),
    };
  }
  throw new Error("❌ Failed to fetch contract creation");
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function safeGetLogs(params, retries = 5) {
  for (let i = 0; i < retries; i++) {
    try {
      return await provider.getLogs(params);
    } catch (err) {
      if (
        (err.code === "BAD_DATA" || err.error?.code === -32005) &&
        i < retries - 1
      ) {
        console.log("Rate limit hit, retrying...");
        await sleep(3000);
      } else {
        throw err;
      }
    }
  }
}

// === MAIN ANALYSIS ===
async function scanToken(tokenAddress) {
  const token = new Contract(tokenAddress, ERC20_ABI, provider);

  const [totalSupplyBN, decimals] = await Promise.all([
    token.totalSupply(),
    token.decimals(),
  ]);
  const totalSupply = parseFloat(ethers.formatUnits(totalSupplyBN, decimals));

  const { block: creationBlock, creator: deployer } = await getCreationDetails(
    tokenAddress
  );
  const latestBlock = await provider.getBlockNumber();

  const TransferTopic = ethers.id("Transfer(address,address,uint256)");
  const balances = {};
  const allocations = {};
  const EXCLUDED = excluded(tokenAddress);

  let current = creationBlock;
  const BATCH = 2000;

  while (current <= latestBlock) {
    const toBlock = Math.min(current + BATCH - 1, latestBlock);
    const logs = await safeGetLogs({
      address: tokenAddress,
      topics: [TransferTopic],
      fromBlock: current,
      toBlock,
    });

    for (const log of logs) {
      const from = "0x" + log.topics[1].slice(26).toLowerCase();
      const to = "0x" + log.topics[2].slice(26).toLowerCase();
      const value = BigInt(log.data);
      const amount = parseFloat(ethers.formatUnits(value, decimals));

      if (!EXCLUDED.has(from)) {
        balances[from] = (balances[from] || 0) - amount;
      }
      if (!EXCLUDED.has(to)) {
        balances[to] = (balances[to] || 0) + amount;
      }

      if ((from === deployer || MULTISENDERS.has(from)) && !EXCLUDED.has(to)) {
        allocations[to] = (allocations[to] || 0) + amount;
      }
    }

    current = toBlock + 1;
    await sleep(300);
  }

  const recipients = Object.keys(allocations);
  let totalSent = 0;
  for (const amt of Object.values(allocations)) totalSent += amt;

  const holders = [];
  const sellers = [];
  let totalHeld = 0;

  for (const wallet of recipients) {
    const bal = balances[wallet] || 0;
    const threshold = 1e-6;
    if (bal > threshold) {
      holders.push({ wallet, balance: bal });
      totalHeld += bal;
    } else {
      sellers.push(wallet);
    }
  }

  const percentSent = ((totalSent / totalSupply) * 100).toFixed(2);
  const percentHeld = ((totalHeld / totalSupply) * 100).toFixed(2);
  const percentSold = (((totalSent - totalHeld) / totalSupply) * 100).toFixed(
    2
  );

  return `
<strong>===== SUMMARY =====</strong>

<strong>Token:</strong> <code>${tokenAddress}</code>
<strong>Deployer:</strong> <code>${deployer}</code>
<strong>Total Supply:</strong> <code>${totalSupply.toLocaleString()}</code>

<strong>Total Sent Out:</strong> <code>${totalSent.toFixed(2)}</code> 
<strong>% of Total Supply Sent:</strong> <code>${percentSent}%</code>
<strong>% Still Held by Recipients:</strong> <code>${percentHeld}%</code>
<strong>% Sold by Recipients:</strong> <code>${percentSold}%</code>

<strong>===== Wallets Still Holding (${holders.length}) =====</strong>
${holders
  .map((h) => `<code>${h.wallet}</code> → ${h.balance.toFixed(2)}`)
  .slice(0, 20)
  .join("\n")}

<strong>===== Wallets That Sold (${sellers.length}) =====</strong>
${sellers
  .slice(0, 20)
  .map((s) => `<code>${s}</code>`)
  .join("\n")}
`;
}

// === BOT ===
const bot = new Telegraf(BOT_TOKEN, { handlerTimeout: 9_000_000 });
const activeScans = new Set(); // Track users scanning

bot.start(async (ctx) => {
  await ctx.reply(
    `👋 Welcome ${ctx.from.first_name}!\n\nSend /scan <tokenAddress> to analyze a token distribution.`,
    { reply_to_message_id: ctx.message.message_id }
  );
});

bot.command("scan", async (ctx) => {
  const userId = ctx.from.id;

  if (activeScans.has(userId)) {
    return ctx.reply("⏳ You already have a scan running. Please wait.", {
      reply_to_message_id: ctx.message.message_id,
    });
  }

  const parts = ctx.message.text.trim().split(" ");
  if (parts.length < 2) {
    return ctx.reply("Usage: /scan <tokenAddress>", {
      reply_to_message_id: ctx.message.message_id,
    });
  }

  const tokenAddress = parts[1].trim();
  activeScans.add(userId);

  const loadingMsg = await ctx.reply("⏳ Scanning, please wait...", {
    reply_to_message_id: ctx.message.message_id,
  });

  // Run asynchronously so /start still works
  setImmediate(async () => {
    try {
      const result = await scanToken(tokenAddress);
      await ctx.deleteMessage(loadingMsg.message_id);
      await ctx.reply(result, {
        parse_mode: "HTML",
        reply_to_message_id: ctx.message.message_id,
      });
    } catch (err) {
      console.error("Scan error:", err.message);
      await ctx.reply("❌ Error scanning token: " + err.message, {
        reply_to_message_id: ctx.message.message_id,
      });
    } finally {
      activeScans.delete(userId);
    }
  });
});

bot.catch((err, ctx) => {
  console.error(`Telegraf error for update ${ctx.update.update_id}:`, err);
});

bot.launch();
console.log("🚀 Bot running...");

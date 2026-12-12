
const NodeCache = require('node-cache');
const express = require('express');
const axios = require('axios');
require('dotenv').config();

const app = express();
const port = 3000;

// BSCSCAN API Key (ENV)
const apiKey = process.env.BSCSCAN_API_KEY;

// Contract address of CGPT token (ENV)
const cgptContractAddress = process.env.CGPT_CONTRACT_ADDRESS;

// Maximum Supply of CGPT token (ENV)
const MaxSupply = process.env.CGPT_MAX_SUPPLY;

const cache = new NodeCache({ stdTTL: 600 }); // Set the cache expiration time to 600 seconds (10 minutes)

// Bounded upstream client: no hung sockets, no oversized bodies, no redirects.
const etherscan = axios.create({ timeout: 10000, maxContentLength: 1000000, maxRedirects: 0 });

// Single-flight: concurrent cache misses share one in-flight upstream load
// instead of each starting its own Etherscan loop.
// Failure policy (C10 row 647): a refresh must finish within REFRESH_DEADLINE_MS (it is aborted, so a stalled
// upstream holds one refresh, never more). After a failed refresh no new upstream refresh starts for that key for
// FAILURE_BACKOFF_MS: callers get the last good value if it is under STALE_MAX_MS old, otherwise the error, at once.
// ponytail: route responses built on a stale value are cached like fresh ones (600 s), so served data is at most
// STALE_MAX_MS + 600 s old; mark stale responses if that bound ever needs to be tighter.
const REFRESH_DEADLINE_MS = Number(process.env.ETHERSCAN_REFRESH_DEADLINE_MS) || 30000;
const FAILURE_BACKOFF_MS = Number(process.env.ETHERSCAN_FAILURE_BACKOFF_MS) || 60000;
const STALE_MAX_MS = Number(process.env.ETHERSCAN_STALE_MAX_MS) || 3600000;
const inflight = new Map();
// Etherscan answers errors and rate limits with HTTP 200 and a text result: that is a failed refresh, not a value.
function numeric(response) {
  const result = response?.data?.result;
  if (!/^\d+$/.test(String(result))) throw new Error('Etherscan returned no numeric result');
  return result;
}
const lastGood = new Map(); // key -> { at, value }
const lastFailure = new Map(); // key -> { at, error }
function fallback(key, error) {
  const good = lastGood.get(key);
  if (good && Date.now() - good.at < STALE_MAX_MS) return good.value;
  throw error;
}
function cached(key, load) {
  const hit = cache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  const failed = lastFailure.get(key);
  if (failed && Date.now() - failed.at < FAILURE_BACKOFF_MS) {
    try { return Promise.resolve(fallback(key, failed.error)); } catch (e) { return Promise.reject(e); }
  }
  if (!inflight.has(key)) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`refresh exceeded ${REFRESH_DEADLINE_MS} ms`)), REFRESH_DEADLINE_MS);
    inflight.set(key, load(ac.signal)
      .then(value => { cache.set(key, value); lastGood.set(key, { at: Date.now(), value }); lastFailure.delete(key); return value; },
        error => { lastFailure.set(key, { at: Date.now(), error }); return fallback(key, error); })
      .finally(() => { clearTimeout(timer); inflight.delete(key); }));
  }
  return inflight.get(key);
}

// List of contract addresses with additional information
const contractAddresses = [
  {
    address: '0x1f7bAAf93e0449394e80f3A24c14fB2fA667495c',
    chain: 'BSC',
    type: 'TeamFinance Vesting',
    wallet: 'KOLs Round (ref: tokenomics)', 
  },
  {
    address: '0x0aaf30015ee2393dbeab2d8830f6d244f2dfa0f1',
    chain: 'BSC',
    type: 'TeamFinance Vesting',
    wallet: 'Farming/Staking (ref: tokenomics)', 
  },
  {
    address: '0x3A53269cAE3281155e51d06Ffe14fdE8DC3662f7',
    chain: 'BSC',
    type: 'Vesting Portal (Claim.ChainGPT.org)',
    wallet: 'Claim Portal (variuos rounds)', 
  },
  {
    address: '0xb63ea5700834975e8349cfd2d54216f7749b0e49',
    chain: 'BSC',
    type: 'TeamFinance Vesting',
    wallet: 'Liquidity Allocation (ref: tokenomics)', 
  },
  {
    address: '0x9d9ceebf7fb22df325c37591c43c7c0e0f36c6a2',
    chain: 'BSC',
    type: 'TeamFinance Vesting',
    wallet: 'Private B Round (ref: tokenomics)', 
  },
  {
    address: '0x2d842cf79aa3d6bcef9e37dd9d8809ebab813ad5',
    chain: 'BSC',
    type: 'TeamFinance Vesting',
    wallet: 'Private A Round (ref: tokenomics)', 
  },
  {
    address: '0x73e49c140c35fc1cc0c716f00d435e22ab8c1305',
    chain: 'BSC',
    type: 'TeamFinance Vesting',
    wallet: 'Treasury, Team, DAO Fund, Marketing, Development (ref: tokenomics)', 
  },
  {
    address: '0x39f119f1d89ba0e14daded2a5901f3c42135726c',
    chain: 'BSC',
    type: 'TeamFinance Vesting',
    wallet: 'Available Advisory Tokens (ref: tokenomics)', 
  },
      {
    address: '0x926D28476A4bB4F7E4c27C913a3495b3d7393006',
    chain: 'BSC',
    type: 'TeamFinance  Contract (Locked)',
    wallet: 'Seedify  Incubation Fee (1%)', 
  },
];


async function getTotalSupply() {
  return cached('totalSupply', async signal => {
    try {
      const url = `https://api.etherscan.io/v2/api?chainid=56&module=stats&action=tokensupply&contractaddress=${cgptContractAddress}&apikey=${apiKey}`;
      return numeric(await etherscan.get(url, { signal }));
    } catch (error) {
      console.error('Error fetching total supply:', error.message);
      throw error;
    }
  });
}

// Balances of the excluded contracts, fetched sequentially (Etherscan rate limit) once per cache window.
function fetchBalances() {
  return cached('rawBalances', async signal => {
    const balances = [];
    for (const { address, chain, type, wallet, name } of contractAddresses) {
      await new Promise(resolve => setTimeout(resolve, 250));
      signal.throwIfAborted();
      const url = `https://api.etherscan.io/v2/api?chainid=56&module=account&action=tokenbalance&contractaddress=${cgptContractAddress}&address=${address}&tag=latest&apikey=${apiKey}`;
      const balance = parseInt(numeric(await etherscan.get(url, { signal })));
      balances.push({ address, balance, chain, type, wallet, name });
    }
    return balances;
  });
}

// This is the home-page URL that will show a detailed list of the excluded addresses from the supply and all the data such as total supply, burnt supply, circulating supply, etc.
app.get('/', async (req, res) => {
  const cachedBalances = cache.get('balances');
  if (cachedBalances !== undefined) {
    res.send(cachedBalances);
    return;
  }

  try {
    const balances = [...await fetchBalances()]; // copy: sorted below

    balances.sort((a, b) => b.balance - a.balance); // Sort balances in descending order

    let totalBalance = 0;
    
    let tableRows = '';

    for (const { address, balance, chain, type, wallet } of balances) {
      totalBalance += balance;
      const bscScanLink = `https://bscscan.com/token/${cgptContractAddress}?a=${address}`;
 
      tableRows += `<tr>
      <td><a href="${bscScanLink}" target="_blank">${address}</a></td>
        <td>${Math.floor(balance / 10 ** 18).toLocaleString()}</td>
        <td>${chain}</td>
        <td>${type}</td>
        <td>${wallet}</td>
      </tr>`;
    }

    const totalSupplyEndpointResult = await getTotalSupply();
    const burntTokens = MaxSupply - Math.floor(totalSupplyEndpointResult / 10 ** 18);
    const totalSupply = MaxSupply - Math.floor(totalBalance / 10 ** 18) - burntTokens;

    const htmlResponse = ` <style>
    body {
      font-family: Arial, sans-serif;
      margin: 0;
      padding: 20px;
      background-color: #f5f5f5;
    }
  
    h1 {
      color: #333;
      font-size: 32px;
      margin-bottom: 20px;
      text-align: center;
    }
  
    p {
      color: #666;
      font-size: 16px;
      margin-bottom: 10px;
    }
  
    table {
      border-collapse: collapse;
      width: 100%;
      margin-bottom: 20px;
      box-shadow: 0 2px 5px rgba(0, 0, 0, 0.1);
      background-color: #fff;
    }
  
    th,
    td {
      border: 1px solid #ddd;
      padding: 12px;
      text-align: left;
    }
  
    th {
      background-color: #f9f9f9;
      font-weight: bold;
      font-size: 16px;
    }
  
    tr:nth-child(even) {
      background-color: #f2f2f2;
    }
  
    a {
      color: #337ab7;
      text-decoration: underline;
    }
  
    a:hover {
      color: #23527c;
    }
  
    .title-row {
      background-color: #333;
      color: black;
      font-weight: bold;
      font-size: 18px;
    }
  
    .total-supply-row {
      background-color: #f9f9f9;
    }
  
    .empty-row {
      background-color: transparent;
    }
  
    /* Responsive Styles */
    @media screen and (max-width: 600px) {
      h1 {
        font-size: 24px;
      }
  
      p {
        font-size: 14px;
      }
  
      th,
      td {
        padding: 8px;
      }
    }
  </style>
  
  <h1>$CGPT Circulating Supply Tracker</h1>
  <p>Total Supply: 1,000,000,000</p>
  <p>Burnt $CGPT: ${burntTokens.toLocaleString()}</p>
  <p>Live Circulating Supply of $CGPT: ${totalSupply.toLocaleString()} </p>
  <br><br>
  <table>
    <tr class="title-row">
      <th>Contract Address</th>
      <th>Balance (CGPT)</th>
      <th>Chain</th>
      <th>Type</th>
      <th>Name</th>
    </tr>
    ${tableRows}
    <tr class="empty-row">
      <td colspan="5"></td>
    </tr>
    <tr class="total-supply-row">
      <td>$CGPT Circulating Supply</td>
      <td>${totalSupply.toLocaleString()}</td>
      <td></td>
      <td></td>
      <td></td>
    </tr>
  </table>

    `;

    cache.set('balances', htmlResponse); // Cache the response

    res.send(htmlResponse);
  } catch (error) {
    res.status(500).send('Error fetching data');
  }
});



// This is an API endpoint that will show only the number of the circulating supply (normally used for CMC supply tracking)
app.get('/supply', async (req, res) => {
  const cachedSupply = cache.get('supply');
  if (cachedSupply !== undefined) {
    res.send(cachedSupply);
    return;
  }

  try {
    const balances = [...await fetchBalances()]; // copy: sorted below

    balances.sort((a, b) => b.balance - a.balance); // Sort balances in descending order

    let totalBalance = 0;
    let tableRows = '';

    for (const { address, balance, chain, type, wallet } of balances) {
      totalBalance += balance;
      tableRows += `<tr>
        <td>${address}</td>
        <td>${Math.floor(balance / 10 ** 18)}</td>
        <td>${chain}</td>
        <td>${type}</td>
        <td>${wallet}</td>
      </tr>`;
    }

    const totalSupplyEndpointResult = await getTotalSupply();
    const burntTokens = MaxSupply - Math.floor(totalSupplyEndpointResult / 10 ** 18);
    const totalSupply = MaxSupply - Math.floor(totalBalance / 10 ** 18) - burntTokens;

    const htmlResponse = `${totalSupply}`;

    cache.set('supply', htmlResponse); // Cache the supply response

    res.send(htmlResponse);
  } catch (error) {
    res.status(500).send('Error fetching data');
  }
});


// This API endpoint will show the total supply
app.get('/totalsupply', async (req, res) => {
  const cachedSupply = cache.get('newtotal');
  if (cachedSupply !== undefined) {
    res.send(cachedSupply);
    return;
  }

  try {
    const totalSupplyEndpointResult = await getTotalSupply();
    const burntTokens = MaxSupply - Math.floor(totalSupplyEndpointResult / 10 ** 18);
    const newTotalS = MaxSupply - burntTokens; 
    const htmlResponse = `${newTotalS}`;

    cache.set('newtotal', htmlResponse); // Cache the newtotal response

    res.send(htmlResponse);
  } catch (error) {
    res.status(500).send('Error fetching data');
  }
});



// This API endpoint will show the total tokens burnt
app.get('/burn', async (req, res) => {
  const cachedSupply = cache.get('burn');
  if (cachedSupply !== undefined) {
    res.send(cachedSupply);
    return;
  }

  try {
    const totalSupplyEndpointResult = await getTotalSupply();
    const burntTokens = MaxSupply - Math.floor(totalSupplyEndpointResult / 10 ** 18);

    const htmlResponse = `${burntTokens.toLocaleString()}`;

    cache.set('burn', htmlResponse); // Cache the burn response

    res.send(htmlResponse);
  } catch (error) {
    res.status(500).send('Error fetching data');
  }
});


app.listen(port, () => {
  console.log(`Server listening at http://localhost:${port}`);
});

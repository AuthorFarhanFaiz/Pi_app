import type { KnowledgeArticle } from './types.ts';

export const PI_NETWORK_ARTICLES: KnowledgeArticle[] = [
  {
    id: 'pi-modes',
    category: 'pi_network',
    categoryLabel: 'Pi Network Integration',
    title: 'Environment Modes: Testnet Sandbox vs Testnet Live vs Mainnet',
    sourceDoc: 'docs/ENVIRONMENT_VARIABLES.md / docs/PI_NETWORK_INTEGRATION.md',
    audience: ['GUEST', 'BUYER', 'MERCHANT', 'ADMIN'],
    keywords: ['testnet', 'sandbox', 'testnet_live', 'mainnet', 'pi sdk', 'api key', 'app id', 'validation-key'],
    summary: 'Strict separation across testnet_sandbox, testnet_live, and Mainnet production compliance.',
    content: [
      '1. testnet_sandbox (Default safe mode): Pi SDK loads with sandbox: true. When PI_API_KEY is unset, local/preview checkout uses the server Testnet Sandbox harness safely without real Pi.',
      '2. testnet_live: Connects to real Pi Developer Portal Testnet API v2 (https://api.minepi.com/v2). Requires Worker secret PI_API_KEY and public PI_APP_ID. Sandbox payment IDs (pi_sandbox_*) are strictly rejected with HTTP 400.',
      '3. mainnet: Real-money production mode (Pi.init({ sandbox: false })). Blocked until Pi Business KYB approval, Mainnet App listing approval, PI_API_KEY + PI_APP_ID configuration, and explicit administrator sign-off.',
      'Domain ownership is served at /validation-key.txt via Cloudflare Workers Static Assets.',
    ].join('\n'),
  },
  {
    id: 'pi-safety-gates',
    category: 'pi_network',
    categoryLabel: 'Pi Network Integration',
    title: 'Active Safety Gates & Transaction Caps',
    sourceDoc: 'wrangler.toml / docs/KNOWN_LIMITATIONS.md',
    audience: ['BUYER', 'MERCHANT', 'ADMIN'],
    keywords: ['custodial', 'a2u', 'high value', 'limit', 'cap', '1000 pi', '5000 pi', 'safety gate'],
    summary: 'Explains why custodial A2U payouts and high-value payments remain locked false by default.',
    content: [
      'ENABLE_CUSTODIAL_A2U_PAYOUTS is locked "false": Automated app-to-user payouts stay disabled unless licensed facilitator & Pi KYB approvals exist.',
      'ENABLE_HIGH_VALUE_PAYMENTS is locked "false": Transactions exceeding HIGH_VALUE_THRESHOLD_STROOPS (1,000 Pi default) are blocked until liquidity and compliance approvals are granted.',
      'SINGLE_TX_MAX_STROOPS hard-caps single payments at 5,000 Pi, and transactions >= 500 Pi trigger manual risk review scoring.',
    ].join('\n'),
  },
];

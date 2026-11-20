# Installation Guide

## Prerequisites
- Node.js 20+ and npm 10+
- WordPress 6.2+ with WooCommerce 8.0+ (for plugin installation)
- Pi Developer Portal App (`pi://develop.pi`) for Testnet/Mainnet live credentials

## Local Installation (Testnet Sandbox)
1. Clone repository and install dependencies:
   ```bash
   npm install
   ```
2. Configure environment variables:
   ```bash
   cp .env.example .env
   ```
3. Run database migrations:
   ```bash
   npm run db:migrate
   ```
4. Start the full-stack development server (port 3000):
   ```bash
   npm run dev
   ```
5. Build downloadable ZIP archives:
   ```bash
   npm run package:zips
   ```

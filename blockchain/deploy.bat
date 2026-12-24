@echo off
set DEPLOYER_PRIVATE_KEY=0x1cb4eda122a3b2993ae733412eff709078e5d3d749eada6ea474ecceb5cca8fe
set BESU_RPC_URL=http://localhost:8545
npx hardhat run scripts/deploy.js --network besu

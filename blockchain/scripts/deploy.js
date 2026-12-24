'use strict';
const hre = require('hardhat');

async function main() {
  const AnchorRegistry = await hre.ethers.getContractFactory('AnchorRegistry');

  // Deploy with zero gas price for private QBFT network
  const registry = await AnchorRegistry.deploy({ gasPrice: 0 });
  await registry.waitForDeployment();

  const address = await registry.getAddress();
  console.log('AnchorRegistry deployed to:', address);
  console.log('');
  console.log('Add this to your .env file:');
  console.log('ANCHOR_CONTRACT_ADDRESS=' + address);
  console.log('DEPLOYER_PRIVATE_KEY=0x1cb4eda122a3b2993ae733412eff709078e5d3d749eada6ea474ecceb5cca8fe');
}

main().catch((err) => { console.error(err); process.exit(1); });

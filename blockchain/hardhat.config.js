require('@nomicfoundation/hardhat-toolbox');

// Validator1 key — for local dev deployment only
const DEPLOY_KEY = '0x1cb4eda122a3b2993ae733412eff709078e5d3d749eada6ea474ecceb5cca8fe';

module.exports = {
  solidity: {
    version: '0.8.20',
    settings: { optimizer: { enabled: true, runs: 200 } },
  },
  networks: {
    besu: {
      url:      process.env.BESU_RPC_URL || 'http://localhost:8545',
      accounts: [process.env.DEPLOYER_PRIVATE_KEY || DEPLOY_KEY],
      chainId:  1337,
      timeout:  60000,
      gas:      'auto',
      gasPrice: 0,
    },
  },
};

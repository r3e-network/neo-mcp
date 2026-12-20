/**
 * Comprehensive Unit Tests for Blockchain Operations
 * Testing all blockchain-related operations through NeoService
 */

import { jest } from '@jest/globals';
import { NeoService, NeoNetwork } from '../src/services/neo-service';
import * as neonJs from '@cityofzion/neon-js';
import { TEST_WIF } from './test-wallet';

// Mock data for blockchain operations
const mockBlockchainInfo = {
  height: 12345,
  network: NeoNetwork.MAINNET,
  validators: [
    { publickey: 'key1', votes: '100', active: true },
    { publickey: 'key2', votes: '200', active: true }
  ]
};

const mockBlock = {
  hash: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
  size: 1000,
  version: 0,
  previousblockhash: '0x0987654321fedcba0987654321fedcba0987654321fedcba0987654321fedcba',
  merkleroot: '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
  time: 1600000000,
  index: 12344,
  nonce: '0',
  nextconsensus: 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
  script: { invocation: '', verification: '' },
  tx: []
};

const mockTransaction = {
  hash: '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
  size: 500,
  version: 0,
  nonce: 0,
  sender: 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
  sysfee: '0.1',
  netfee: '0.05',
  validuntilblock: 12400,
  signers: [],
  attributes: [],
  script: '',
  witnesses: []
};

const mockBalance = {
  address: 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
  balance: [
    { asset_name: 'NEO', asset_hash: '0xef4073a0f2b305a38ec4050e4d3d28bc40ea63f5', amount: '100' },
    { asset_name: 'GAS', asset_hash: '0xd2a4cff31913016155e38e474a2c06d08be276cf', amount: '50.5' }
  ]
};

const mockTransferResult = {
  txid: `0x${'c'.repeat(64)}`
};
const mockNetworkMagic = 860833102;

// Mock neon-js
jest.mock('@cityofzion/neon-js', () => ({
  rpc: {
    Query: jest.fn().mockImplementation((q) => q),
    RPCClient: jest.fn().mockImplementation(() => ({
      getBlockCount: jest.fn().mockResolvedValue(12345),
      getVersion: jest.fn().mockResolvedValue({ protocol: { network: mockNetworkMagic } }),
      getValidators: jest.fn().mockResolvedValue(mockBlockchainInfo.validators),
      getBlock: jest.fn().mockResolvedValue(mockBlock),
      getTransaction: jest.fn().mockResolvedValue(mockTransaction),
      getRawTransaction: jest.fn().mockResolvedValue(mockTransaction),
      getUnclaimedGas: jest.fn().mockResolvedValue('50000000'),
      invokeScript: jest.fn().mockResolvedValue({ state: 'HALT', gasconsumed: '100000', stack: [], script: 'mock', tx: 'mock' }),
      invokeFunction: jest.fn().mockImplementation(async (_scriptHash, operation) => ({
        state: 'HALT',
        stack: [{ value: operation === 'decimals' ? '0' : '100000000000' }],
        script: 'mock',
        tx: 'mock',
      })),
      sendRawTransaction: jest.fn().mockResolvedValue(mockTransferResult.txid),
      execute: jest.fn().mockImplementation((queryOrMethod) => {
        const method = typeof queryOrMethod === 'string'
          ? queryOrMethod
          : queryOrMethod?.method;

        switch (method) {
          case 'getblockcount':
            return Promise.resolve(12345);
          case 'getversion':
            return Promise.resolve({ protocol: { network: mockNetworkMagic } });
          case 'getnextblockvalidators':
            return Promise.resolve(mockBlockchainInfo.validators);
          case 'getblock':
            return Promise.resolve(mockBlock);
          case 'getrawtransaction':
            return Promise.resolve(mockTransaction);
          case 'getnep17balances':
            return Promise.resolve({
              address: 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
              balance: [
                { assethash: '0xef4073a0f2b305a38ec4050e4d3d28bc40ea63f5', amount: '100', lastupdatedblock: 12345 },
                { assethash: '0xd2a4cff31913016155e38e474a2c06d08be276cf', amount: '5050000000', lastupdatedblock: 12345 }
              ]
            });
          case 'sendrawtransaction':
            return Promise.resolve(mockTransferResult.txid);
          case 'getversion':
            return Promise.resolve({ protocol: { network: mockNetworkMagic } });
          default:
            return Promise.resolve({ state: 'HALT', stack: [], script: 'mock-script', tx: 'mock-tx', gasconsumed: '100000' });
        }
      })
    }))
  },
  wallet: {
    Account: jest.fn().mockImplementation((wif) => ({
      address: 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
      WIF: wif || 'mock-wif',
      publicKey: 'mock-public-key',
      scriptHash: 'f81a9a9ebf8cc9ae7f9ac3491f5a9f3b282b5e9e',
      contract: { script: 'bW9jay1zY3JpcHQ=' },
      encrypt: jest.fn().mockResolvedValue('encrypted-key'),
      decrypt: jest.fn()
    })),
    getScriptHashFromAddress: jest.fn().mockReturnValue('f81a9a9ebf8cc9ae7f9ac3491f5a9f3b282b5e9e'),
    isAddress: jest.fn().mockImplementation((address) => (
      address === 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr'
    )),
    getAddressFromScriptHash: jest.fn().mockImplementation((scriptHash) => `addr-${String(scriptHash).replace(/^0x/, '').toLowerCase()}`),
    isWIF: jest.fn().mockReturnValue(true),
    isPrivateKey: jest.fn().mockReturnValue(true),
    isNEP2: jest.fn().mockReturnValue(true),
    encrypt: jest.fn().mockResolvedValue('encrypted-wif'),
    decrypt: jest.fn().mockResolvedValue('private-key')
  },
  sc: {
    createScript: jest.fn().mockReturnValue('mock-script'),
    ScriptBuilder: jest.fn().mockImplementation(() => ({
      emitAppCall: jest.fn(),
      emit: jest.fn(),
      build: jest.fn().mockReturnValue('mock-transfer-script')
    })),
    OpCode: {
      ASSERT: 'ASSERT'
    },
    ContractParam: {
      hash160: jest.fn().mockReturnValue('mock-hash160'),
      integer: jest.fn().mockReturnValue('mock-int'),
      string: jest.fn().mockReturnValue('mock-string'),
      array: jest.fn().mockReturnValue('mock-array'),
      any: jest.fn().mockReturnValue('mock-any')
    }
  },
  experimental: {
    nep17: {
      Nep17Contract: jest.fn().mockImplementation(() => ({
        balanceOf: jest.fn().mockResolvedValue(100),
        decimals: jest.fn().mockResolvedValue(0)
      })),
      NEOContract: jest.fn().mockImplementation(() => ({
        claimGas: jest.fn().mockResolvedValue(mockTransferResult.txid)
      }))
    },
    SmartContract: jest.fn().mockImplementation(() => ({
      invoke: jest.fn().mockResolvedValue(mockTransferResult.txid)
    })),
    txHelpers: {
      getSystemFee: jest.fn().mockResolvedValue({ toString: () => '100000' }),
      setBlockExpiry: jest.fn().mockResolvedValue(undefined),
      addFees: jest.fn().mockResolvedValue(undefined)
    }
  },
  api: {
    smartCalculateNetworkFee: jest.fn().mockResolvedValue({ toString: () => '50000' })
  },
  CONST: {
    DEFAULT_ADDRESS_VERSION: 53,
  },
  u: {
    BigInteger: {
      fromDecimal: jest.fn().mockImplementation((value) => ({ toString: () => String(value) })),
    },
    HexString: {
      fromHex: jest.fn().mockReturnValue('mock-hex'),
      fromBase64: jest.fn().mockReturnValue({ toString: () => 'mock-base64' })
    }
  },
  tx: {
    Signer: jest.fn().mockImplementation((value) => value),
    WitnessScope: {
      CalledByEntry: 1,
      Global: 128
    },
    Witness: jest.fn().mockImplementation((config) => config),
    Transaction: jest.fn().mockImplementation(() => {
      const transaction: Record<string, any> = {
        script: '',
        signers: [],
        witnesses: [],
        sign: jest.fn(),
        hash: jest.fn().mockReturnValue(mockTransferResult.txid.replace(/^0x/, '')),
        serialize: jest.fn().mockReturnValue('aa55'),
      };
      transaction.addSigner = jest.fn((signer) => {
        transaction.signers.push(signer);
        return transaction;
      });
      transaction.addWitness = jest.fn((witness) => {
        transaction.witnesses.push(witness);
        return transaction;
      });
      return transaction;
    })
  }
}));

describe('Blockchain Operations', () => {
  let neoService: NeoService;

  beforeEach(() => {
    jest.clearAllMocks();
    neoService = new NeoService('http://localhost:10332', NeoNetwork.MAINNET);
  });

  describe('NeoService constructor', () => {
    test('should create NeoService successfully', () => {
      expect(neoService).toBeDefined();
      expect(neoService.getNetwork()).toBe(NeoNetwork.MAINNET);
    });

    test('should create testnet service', () => {
      const testnetService = new NeoService('http://localhost:20332', NeoNetwork.TESTNET);
      expect(testnetService.getNetwork()).toBe(NeoNetwork.TESTNET);
    });

    test('should throw NetworkError for empty RPC URL', () => {
      expect(() => new NeoService('', NeoNetwork.MAINNET)).toThrow();
    });
  });

  describe('getBlockchainInfo', () => {
    test('should get blockchain info successfully', async () => {
      const info = await neoService.getBlockchainInfo();
      
      expect(info).toHaveProperty('height');
      expect(info).toHaveProperty('blockCount');
      expect(info).toHaveProperty('network');
      expect(info).toHaveProperty('validators');
      expect(info.blockCount).toBe(12345);
      expect(info.height).toBe(12344);
      expect(info.network).toBe(NeoNetwork.MAINNET);
      expect(Array.isArray(info.validators)).toBe(true);
    });

    test('should handle RPC errors', async () => {
      const mockRpcClient = neoService['rpcClient'];
      mockRpcClient.getBlockCount = jest.fn().mockRejectedValue(new Error('RPC Error'));

      await expect(neoService.getBlockchainInfo()).rejects.toThrow('Failed to get blockchain info: RPC Error');
    });
  });

  describe('getBlockCount', () => {
    test('should get block count successfully', async () => {
      const count = await neoService.getBlockCount();
      expect(count).toBe(12345);
    });

    test('should handle RPC errors', async () => {
      const mockRpcClient = neoService['rpcClient'];
      mockRpcClient.getBlockCount = jest.fn().mockRejectedValue(new Error('RPC Error'));

      await expect(neoService.getBlockCount()).rejects.toThrow();
    });
  });

  describe('getBlock', () => {
    test('should get block by height', async () => {
      const block = await neoService.getBlock(12344);
      
      expect(block).toHaveProperty('hash');
      expect(block).toHaveProperty('index');
      expect(block).toHaveProperty('time');
      expect(block.index).toBe(12344);
    });

    test('should get block by hash', async () => {
      const blockHash = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
      const block = await neoService.getBlock(blockHash);
      
      expect(block).toHaveProperty('hash');
      expect(block.hash).toBe(blockHash);
    });

    test('should handle invalid block identifier', async () => {
      const mockRpcClient = neoService['rpcClient'];
      mockRpcClient.getBlock = jest.fn().mockRejectedValue(new Error('Invalid block'));

      await expect(neoService.getBlock(-1)).rejects.toThrow('Failed to get block');
    });
  });

  describe('getTransaction', () => {
    test('should get transaction successfully', async () => {
      const txHash = '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
      const tx = await neoService.getTransaction(txHash);
      
      expect(tx).toHaveProperty('hash');
      expect(tx).toHaveProperty('sender');
      expect(tx).toHaveProperty('sysfee');
      expect(tx).toHaveProperty('netfee');
    });

    test('should handle invalid transaction hash', async () => {
      const mockRpcClient = neoService['rpcClient'];
      mockRpcClient.getRawTransaction = jest.fn().mockRejectedValue(new Error('Invalid transaction hash'));

      await expect(neoService.getTransaction('invalid')).rejects.toThrow('Failed to get transaction');
    });
  });

  describe('getBalance', () => {
    test('should get balance successfully', async () => {
      const balance = await neoService.getBalance('NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr');
      
      expect(balance).toHaveProperty('address');
      expect(balance).toHaveProperty('balance');
      expect(Array.isArray(balance.balance)).toBe(true);
      expect(balance.balance.length).toBeGreaterThan(0);
      
      balance.balance.forEach(asset => {
        expect(asset).toHaveProperty('asset_name');
        expect(asset).toHaveProperty('asset_hash');
        expect(asset).toHaveProperty('amount');
      });
    });

    test('should handle invalid address', async () => {
      await expect(neoService.getBalance(null as unknown as string)).rejects.toThrow(
        'Failed to get balance for address'
      );
    });

    test('should handle empty address', async () => {
      await expect(neoService.getBalance('')).rejects.toThrow();
    });
  });

  describe('transferAssets', () => {
    const mockAccount = {
      address: 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
      WIF: 'mock-wif',
      contract: { script: 'EQ==' },
    };

    test('should transfer assets successfully', async () => {
      const result = await neoService.transferAssets(
        mockAccount,
        'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
        'NEO',
        '1'
      );
      
      expect(result).toHaveProperty('txid');
      expect(result.txid).toBe(mockTransferResult.txid);
    });

    test('should handle invalid recipient address', async () => {
      await expect(
        neoService.transferAssets(mockAccount, '', 'NEO', '1')
      ).rejects.toThrow('Failed to transfer assets');
    });

    test('should handle invalid amount', async () => {
      await expect(
        neoService.transferAssets(mockAccount, 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr', 'NEO', '0')
      ).rejects.toThrow(/amount must be greater than zero/i);
    });

    test('should handle missing account', async () => {
      await expect(
        neoService.transferAssets(null, 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr', 'NEO', '1')
      ).rejects.toThrow('Failed to transfer assets');
    });
  });

  describe('wallet operations', () => {
    test('should create wallet successfully', async () => {
      const wallet = await neoService.createWallet('password123');
      
      expect(wallet).toHaveProperty('address');
      expect(wallet).toHaveProperty('publicKey');
      expect(wallet).toHaveProperty('encryptedPrivateKey');
      // expect(wallet).toHaveProperty('WIF');
    });

    test('should import wallet from WIF', async () => {
      const mockWif = TEST_WIF;
      const wallet = await neoService.importWallet(mockWif);
      
      expect(wallet).toHaveProperty('address');
      expect(wallet).toHaveProperty('publicKey');
      // expect(wallet).toHaveProperty('WIF');
    });

    test('should handle invalid WIF', async () => {
      const walletAccountMock = neonJs.wallet.Account as unknown as jest.Mock;
      walletAccountMock.mockImplementationOnce(() => {
        throw new Error('invalid key');
      });

      await expect(neoService.importWallet('invalid-wif')).rejects.toThrow('Failed to import wallet');
    });
  });

  describe('fee calculation', () => {
    test('should calculate transfer fees', async () => {
      const fees = await neoService.calculateTransferFee(
        'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
        'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
        'NEO',
        '1'
      );

      expect(fees).toHaveProperty('networkFeeDatos');
      expect(fees).toHaveProperty('systemFeeDatos');
      expect(typeof fees.networkFeeDatos).toBe('string');
      expect(typeof fees.systemFeeDatos).toBe('string');
    });

    test('should calculate invocation fees', async () => {
      const fees = await neoService.calculateInvokeFee(
        'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
        '0x1234567890abcdef1234567890abcdef12345678',
        'transfer',
        []
      );
      
      expect(fees).toHaveProperty('networkFeeDatos');
      expect(fees).toHaveProperty('systemFeeDatos');
    });
  });

  describe('contract invocation', () => {
    const mockAccount = {
      address: 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
      WIF: 'mock-wif',
      contract: { script: 'EQ==' },
    };

    test('should invoke contract successfully', async () => {
      const result = await neoService.invokeContract(
        mockAccount,
        '0x1234567890abcdef1234567890abcdef12345678',
        'transfer',
        []
      );
      
      expect(result).toHaveProperty('txid');
    });

    test('should handle invalid script hash', async () => {
      await expect(
        neoService.invokeContract(
          mockAccount,
          '',
          'transfer',
          []
        )
      ).rejects.toThrow('Failed to invoke write contract');
    });
  });

  describe('GAS claiming', () => {
    const mockAccount = {
      address: 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr',
      WIF: 'mock-wif',
      contract: { script: 'EQ==' },
    };

    test('should claim GAS successfully', async () => {
      const result = await neoService.claimGas(mockAccount);
      expect(result).toHaveProperty('txid');
    });

    test('should handle missing account', async () => {
      await expect(neoService.claimGas(null as any)).rejects.toThrow();
    });
  });

  describe('transaction status checking', () => {
    test('should check transaction status', async () => {
      const txHash = '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
      const tx = await neoService.getTransaction(txHash);
      expect(tx).toHaveProperty('hash');
    });

    test('should handle invalid transaction hash', async () => {
      const mockRpcClient = neoService['rpcClient'];
      mockRpcClient.getRawTransaction = jest.fn().mockRejectedValue(new Error('not found'));
      await expect(neoService.getTransaction('0x1')).rejects.toThrow('Failed to get transaction');
    });
  });

  describe('network operations', () => {
    test('should get network', () => {
      expect(neoService.getNetwork()).toBe(NeoNetwork.MAINNET);
    });

    test('should handle network errors gracefully', async () => {
      const mockRpcClient = neoService['rpcClient'];
      mockRpcClient.execute = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

      const result = await neoService.getBlockchainInfo(); expect(result).toBeDefined();
    });
  });

  describe('error handling', () => {
    test('should handle RPC client initialization errors', () => {
      expect(() => new NeoService('not-a-url', NeoNetwork.MAINNET)).toThrow('Failed to initialize Neo RPC client');
    });

    test('should provide detailed error messages', async () => {
      const mockRpcClient = neoService['rpcClient'];
      mockRpcClient.getBlockCount = jest.fn().mockRejectedValue(new Error('Detailed test error'));

      await expect(neoService.getBlockchainInfo()).rejects.toThrow('Failed to get blockchain info: Detailed test error');
    });
  });

  describe('edge cases', () => {
    test('rejects an empty count instead of reporting the genesis block', async () => {
      const mockRpcClient = neoService['rpcClient'];
      mockRpcClient.getBlockCount = jest.fn().mockResolvedValue(null);

      await expect(neoService.getBlockchainInfo()).rejects.toThrow('Failed to get blockchain info: Invalid N3 block count');
    });

    test('should handle malformed responses', async () => {
      const mockRpcClient = neoService['rpcClient'];
      // Mock execute to return non-array for both validator RPC methods
      const originalExecute = mockRpcClient.execute;
      mockRpcClient.execute = jest.fn().mockImplementation((queryOrMethod: unknown) => {
        const q = queryOrMethod as Record<string, unknown>;
        const method = typeof queryOrMethod === 'string' ? queryOrMethod : q?.method;
        if (method === 'getvalidators' || method === 'getnextblockvalidators') {
          return Promise.resolve('not-an-array');
        }
        return originalExecute(queryOrMethod);
      });
      const info = await neoService.getBlockchainInfo();
      mockRpcClient.execute = originalExecute;

      expect(info.validators).toEqual([]);
      expect(info.blockCount).toBe(12345);
      expect(info.height).toBe(12344);
    });

    test('should validate input parameters', async () => {
      await expect(neoService.getBalance(undefined as unknown as string)).rejects.toThrow(
        'Failed to get balance for address'
      );
      await expect(
        neoService.transferAssets({ address: '' }, 'NaMLm1hwCaQitxmLboJGo2XJkG8PSYvuyr', 'NEO', '1')
      ).rejects.toThrow('Failed to transfer assets');
    });
  });
}); 

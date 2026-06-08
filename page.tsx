'use client';
import { useState, useCallback } from 'react';
import { useWallet } from '@/hooks/useWallet';
import FundAccount from '@/components/FundAccount';
import AddTrustline from '@/components/AddTrustline';
import BalanceCard from '@/components/BalanceCard';
import VoucherApp from '@/components/VoucherApp';

export default function Home() {
  const wallet = useWallet();
  const { publicKey } = wallet;
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = useCallback(() => setRefreshKey((k) => k + 1), []);

  return (
    <main className="min-h-screen w-full bg-[#f0f2f5] px-4 py-8">
      <div className="mx-auto max-w-lg">
        <header className="mb-4">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">Stellar Remittance Voucher</h1>
            <p className="text-sm text-gray-500">Freighter · QR vouchers · Stellar testnet</p>
          </div>
        </header>

        {publicKey && (
          <div className="mb-3 rounded-[7px] border border-[#e0e0e0] bg-white p-3">
            <div className="mb-3 flex flex-wrap items-center gap-3">
              <FundAccount publicKey={publicKey} onFunded={refresh} />
              <AddTrustline publicKey={publicKey} onDone={refresh} />
            </div>
            <BalanceCard publicKey={publicKey} refreshKey={refreshKey} />
            <button
              onClick={refresh}
              className="mt-3 text-xs text-gray-500 underline hover:text-gray-700"
            >
              Refresh balances
            </button>
          </div>
        )}

        <VoucherApp wallet={wallet} onSent={refresh} />

        <footer className="mt-6 text-center text-xs text-gray-400">
          Built for the StellarX PH workshop @ PUP QC.
        </footer>
      </div>
    </main>
  );
}

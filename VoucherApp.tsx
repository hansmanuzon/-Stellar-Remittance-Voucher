'use client';

import Script from 'next/script';
import { useEffect, useMemo, useRef, useState } from 'react';
import { buildPaymentXDR, pollTransaction, submitSignedXDR, type AssetCode } from '@/lib/payment';
import { NETWORK_PASSPHRASE } from '@/lib/stellar';
import type { WalletState } from '@/hooks/useWallet';

type PageName = 'create' | 'redeem' | 'history';
type VoucherStatus = 'pending' | 'redeemed';
type VoucherCurrency = 'PHP' | 'XLM' | 'USDC';

type Voucher = {
  id: string;
  amount: number;
  currency: VoucherCurrency;
  sender: string;
  recipient: string;
  destAddress: string;
  xdr: string;
  expiry: string;
  status: VoucherStatus;
  realXdr: boolean;
  sourceAddress?: string;
};

type RedeemState = 'idle' | 'processing' | 'found' | 'submitting' | 'confirmed' | 'error';

type QRCodeConstructor = {
  new (
    element: HTMLElement,
    options: {
      text: string;
      width: number;
      height: number;
      colorDark: string;
      colorLight: string;
      correctLevel?: number;
    },
  ): void;
  CorrectLevel?: { L: number; M: number; Q: number; H: number };
};

declare global {
  interface Window {
    QRCode?: QRCodeConstructor;
    jsQR?: (
      data: Uint8ClampedArray,
      width: number,
      height: number,
      options?: { inversionAttempts?: string },
    ) => { data: string } | null;
  }
}

const QR_SIZE = 400;
const DEFAULT_DEST = 'GBCZTCB7MFKFQXALFXM7K3RKIVXW7TNMWDXV7KXCAXMZEBKVJXFLVYS';

const currencyLabel: Record<VoucherCurrency, string> = {
  PHP: 'Philippine Peso · USDC on Stellar',
  XLM: 'Stellar Lumens · Native asset',
  USDC: 'USD Coin · Circle USDC on Stellar',
};

const currencyLong: Record<VoucherCurrency, string> = {
  PHP: 'PHP — Philippine Peso',
  XLM: 'XLM — Stellar Lumens',
  USDC: 'USDC — USD Coin',
};

function symbol(currency: VoucherCurrency) {
  if (currency === 'PHP') return '₱';
  if (currency === 'XLM') return 'XLM ';
  return 'USDC ';
}

function makeId() {
  return `VCH-${Math.random().toString(36).slice(2, 6).toUpperCase()}-${Math.random()
    .toString(36)
    .slice(2, 6)
    .toUpperCase()}`;
}

function makeDemoXdr() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let value = 'DEMO-XDR-';
  for (let i = 0; i < 120; i++) value += chars[Math.floor(Math.random() * chars.length)];
  return value;
}

function formatAmount(voucher: Pick<Voucher, 'amount' | 'currency'>) {
  return `${symbol(voucher.currency)}${Number(voucher.amount || 0).toFixed(2)}`;
}

function shortenAddress(address: string) {
  if (!address) return 'No address';
  return `${address.slice(0, 8)}...${address.slice(-6)}`;
}

export default function VoucherApp({
  wallet,
  onSent,
}: {
  wallet: WalletState;
  onSent: () => void;
}) {
  const [activePage, setActivePage] = useState<PageName>('create');
  const [amount, setAmount] = useState('500');
  const [currency, setCurrency] = useState<VoucherCurrency>('PHP');
  const [sender, setSender] = useState('Juan dela Cruz');
  const [recipient, setRecipient] = useState('Maria Santos');
  const [destAddress, setDestAddress] = useState(DEFAULT_DEST);
  const [expiryHours, setExpiryHours] = useState('72');
  const [history, setHistory] = useState<Voucher[]>([]);
  const [lastVoucher, setLastVoucher] = useState<Voucher | null>(null);
  const [pendingVoucher, setPendingVoucher] = useState<Voucher | null>(null);
  const [manualCode, setManualCode] = useState('');
  const [redeemState, setRedeemState] = useState<RedeemState>('idle');
  const [redeemError, setRedeemError] = useState('');
  const [generateError, setGenerateError] = useState('');
  const [txHash, setTxHash] = useState('');
  const [qrPayload, setQrPayload] = useState('');
  const [qrReady, setQrReady] = useState(false);
  const [scannerReady, setScannerReady] = useState(false);

  const qrWrapRef = useRef<HTMLDivElement | null>(null);
  const hiResCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const exportCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const decodeCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const amountNumber = Number.parseFloat(amount) || 0;
  const displayAmount = useMemo(
    () => `${symbol(currency)}${amountNumber.toFixed(2)}`,
    [amountNumber, currency],
  );

  const syncWalletAddress = () => {
    if (wallet.publicKey) setDestAddress(wallet.publicKey);
    else wallet.connect();
  };

  const makeQrPayload = (voucher: Voucher) =>
    JSON.stringify({
      id: voucher.id,
      amount: voucher.amount,
      currency: voucher.currency,
      sender: voucher.sender,
      recipient: voucher.recipient,
      destAddress: voucher.destAddress,
      expiry: voucher.expiry,
      status: voucher.status,
      realXdr: voucher.realXdr,
      sourceAddress: voucher.sourceAddress,
    });

  const loadScript = (src: string) =>
    new Promise<void>((resolve, reject) => {
      const existing = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
      if (existing) {
        if (existing.dataset.loaded === 'true') resolve();
        existing.addEventListener('load', () => resolve(), { once: true });
        existing.addEventListener('error', () => reject(new Error(`Could not load ${src}`)), { once: true });
        return;
      }

      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = () => {
        script.dataset.loaded = 'true';
        resolve();
      };
      script.onerror = () => reject(new Error(`Could not load ${src}`));
      document.head.appendChild(script);
    });

  const ensureQrLibrary = async () => {
    if (window.QRCode) return;
    await loadScript('https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js');
    if (!window.QRCode) throw new Error('QR generator did not initialize. Check your internet connection and try again.');
    setQrReady(true);
  };

  const drawQr = (qrData: string) => {
    if (!qrWrapRef.current || !hiResCanvasRef.current || !window.QRCode) return false;

    qrWrapRef.current.innerHTML = '';
    const hiRes = hiResCanvasRef.current;
    hiRes.width = QR_SIZE;
    hiRes.height = QR_SIZE;

    const temp = document.createElement('div');
    temp.style.cssText = 'position:absolute;left:-9999px;top:-9999px';
    document.body.appendChild(temp);

    try {
      const QRCode = window.QRCode;
      const correctLevel = QRCode.CorrectLevel?.M ?? QRCode.CorrectLevel?.L;
      new QRCode(temp, {
        text: qrData,
        width: QR_SIZE,
        height: QR_SIZE,
        colorDark: '#1a6b4a',
        colorLight: '#ffffff',
        ...(correctLevel !== undefined ? { correctLevel } : {}),
      });
    } catch (error) {
      document.body.removeChild(temp);
      console.error('Could not generate QR code:', error);
      return false;
    }

    window.setTimeout(() => {
      const src = temp.querySelector('canvas') || temp.querySelector('img');
      if (src) {
        const ctx = hiRes.getContext('2d');
        const displayCanvas = document.createElement('canvas');
        displayCanvas.width = 100;
        displayCanvas.height = 100;
        displayCanvas.style.cssText = 'width:100px;height:100px;image-rendering:pixelated';
        const dctx = displayCanvas.getContext('2d');
        if (dctx) dctx.imageSmoothingEnabled = false;

        const draw = (image: CanvasImageSource) => {
          ctx?.drawImage(image, 0, 0, QR_SIZE, QR_SIZE);
          dctx?.drawImage(image, 0, 0, 100, 100);
          qrWrapRef.current?.appendChild(displayCanvas);
        };

        if (src instanceof HTMLCanvasElement) {
          draw(src);
        } else if (src instanceof HTMLImageElement) {
          const img = new Image();
          img.onload = () => draw(img);
          img.src = src.src;
        }
      }
      if (document.body.contains(temp)) document.body.removeChild(temp);
    }, 100);
    return true;
  };

  useEffect(() => {
    if (lastVoucher && qrPayload && qrReady) {
      drawQr(qrPayload);
    }
  }, [lastVoucher, qrPayload, qrReady]);

  const generateVoucher = async () => {
    if (!amountNumber || amountNumber <= 0) {
      window.alert('Please enter a valid amount.');
      return;
    }
    if (!destAddress.trim()) {
      window.alert('Please enter a recipient Stellar address.');
      return;
    }
    setGenerateError('');
    await ensureQrLibrary();

    const id = makeId();
    const expiry = new Date(Date.now() + Number.parseInt(expiryHours, 10) * 3600000);
    const realXdr = Boolean(wallet.publicKey && currency !== 'PHP');
    const xdr = realXdr
      ? 'A fresh Stellar XDR will be built when this voucher is submitted.'
      : makeDemoXdr();

    const voucher: Voucher = {
      id,
      amount: amountNumber,
      currency,
      sender: sender || 'Anonymous',
      recipient: recipient || 'Recipient',
      destAddress: destAddress.trim(),
      xdr,
      expiry: expiry.toISOString(),
      status: 'pending',
      realXdr,
      sourceAddress: wallet.publicKey ?? undefined,
    };

    setLastVoucher(voucher);
    setHistory((items) => [voucher, ...items]);
    setQrPayload(makeQrPayload(voucher));
  };

  const downloadVoucherJPEG = () => {
    if (!lastVoucher || !hiResCanvasRef.current || !exportCanvasRef.current) return;
    const pad = 40;
    const canvas = exportCanvasRef.current;
    canvas.width = QR_SIZE + pad * 2;
    canvas.height = QR_SIZE + pad * 2;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(hiResCanvasRef.current, pad, pad, QR_SIZE, QR_SIZE);
    const link = document.createElement('a');
    link.download = `${lastVoucher.id}-QR.jpg`;
    link.href = canvas.toDataURL('image/jpeg', 0.98);
    link.click();
  };

  const showFound = (voucher: Voucher) => {
    setPendingVoucher(voucher);
    setRedeemState('found');
    setRedeemError('');
  };

  const showError = (message: string) => {
    setRedeemError(message);
    setRedeemState('error');
  };

  const handleScannedData = (raw: string) => {
    try {
      const parsed = JSON.parse(raw) as Partial<Voucher> & { dest?: string; exp?: string };
      if (parsed.id && parsed.amount !== undefined && (parsed.destAddress || parsed.dest)) {
        const found = history.find((item) => item.id === parsed.id);
        showFound(found ?? {
          id: parsed.id,
          amount: Number(parsed.amount),
          currency: parsed.currency ?? 'PHP',
          sender: parsed.sender ?? 'Unknown',
          recipient: parsed.recipient ?? 'Recipient',
          destAddress: parsed.destAddress ?? parsed.dest ?? '',
          xdr: parsed.xdr ?? 'A fresh Stellar XDR will be built when this voucher is submitted.',
          expiry: parsed.expiry ?? parsed.exp ?? '2099-01-01T00:00:00.000Z',
          status: parsed.status ?? 'pending',
          realXdr: Boolean(parsed.realXdr),
          sourceAddress: parsed.sourceAddress,
        });
        return;
      }
      showError('QR scanned but does not contain valid voucher data.');
    } catch {
      if (raw.startsWith('VCH-')) redeemByCode(raw.trim());
      else showError('QR data could not be parsed as a voucher.');
    }
  };

  const processQRImage = (file: File) => {
    if (!scannerReady || !window.jsQR) {
      showError('QR scanner is still loading. Try again in a moment.');
      return;
    }
    if (!file.type.startsWith('image/')) {
      showError('Please drop an image file.');
      return;
    }

    setRedeemState('processing');
    const reader = new FileReader();
    reader.onload = (event) => {
      const img = new Image();
      img.onload = () => {
        const canvas = decodeCanvasRef.current;
        if (!canvas || !window.jsQR) return;
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(img, 0, 0);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        let code = window.jsQR(imageData.data, imageData.width, imageData.height, {
          inversionAttempts: 'attemptBoth',
        });

        if (!code) {
          const upscale = 2;
          const c2 = document.createElement('canvas');
          c2.width = img.naturalWidth * upscale;
          c2.height = img.naturalHeight * upscale;
          const c2x = c2.getContext('2d');
          c2x?.drawImage(img, 0, 0, c2.width, c2.height);
          const data2 = c2x?.getImageData(0, 0, c2.width, c2.height);
          if (data2) code = window.jsQR(data2.data, data2.width, data2.height, { inversionAttempts: 'attemptBoth' });
        }

        if (code) handleScannedData(code.data);
        else showError('No QR code found in this image. Try the downloaded voucher JPEG.');
      };
      img.onerror = () => showError('Could not load image. Please try another file.');
      img.src = String(event.target?.result ?? '');
    };
    reader.readAsDataURL(file);
  };

  const redeemByCode = (code: string) => {
    const normalized = code.trim().toUpperCase();
    const found = history.find((item) => item.id === normalized || normalized.startsWith(item.id));
    if (found) {
      showFound(found);
      return;
    }
    if (normalized.startsWith('VCH-')) {
      showFound({
        id: normalized,
        amount: 500,
        currency: 'PHP',
        sender: 'Demo Sender',
        recipient: 'You',
        destAddress: DEFAULT_DEST,
        xdr: makeDemoXdr(),
        expiry: new Date(Date.now() + 72 * 3600000).toISOString(),
        status: 'pending',
        realXdr: false,
      });
      return;
    }
    showError('Voucher not found. Use a VCH-XXXX-XXXX code or scan a voucher QR.');
  };

  const submitToStellar = async () => {
    if (!pendingVoucher || pendingVoucher.status === 'redeemed') return;
    setRedeemState('submitting');
    try {
      let hash = Array.from({ length: 64 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');

      if (pendingVoucher.realXdr) {
        if (!wallet.publicKey) {
          throw new Error('Connect Freighter before submitting this real Stellar voucher.');
        }
        if (pendingVoucher.sourceAddress && pendingVoucher.sourceAddress !== wallet.publicKey) {
          throw new Error('Connect the Freighter account that created this voucher before submitting it.');
        }
        const freshXdr = await buildPaymentXDR(
          wallet.publicKey,
          pendingVoucher.destAddress,
          Number(pendingVoucher.amount).toFixed(7),
          pendingVoucher.currency as AssetCode,
        );
        const freighter = await import('@stellar/freighter-api');
        const signed = await freighter.signTransaction(freshXdr, {
          networkPassphrase: NETWORK_PASSPHRASE,
          address: wallet.publicKey,
        });
        if (signed.error) {
          throw new Error(typeof signed.error === 'string' ? signed.error : 'Signing was rejected');
        }
        hash = await submitSignedXDR(signed.signedTxXdr);
        await pollTransaction(hash);
        onSent();
      } else {
        await new Promise((resolve) => setTimeout(resolve, 1800));
      }

      const redeemed = { ...pendingVoucher, status: 'redeemed' as const };
      setPendingVoucher(redeemed);
      setHistory((items) => items.map((item) => (item.id === redeemed.id ? redeemed : item)));
      setTxHash(hash);
      setRedeemState('confirmed');
    } catch (error) {
      showError(error instanceof Error ? error.message : 'Submission failed.');
    }
  };

  const resetRedeem = () => {
    setPendingVoucher(null);
    setManualCode('');
    setRedeemState('idle');
    setRedeemError('');
    setTxHash('');
  };

  const isRedeemed = pendingVoucher?.status === 'redeemed';
  const isExpired = pendingVoucher ? new Date() > new Date(pendingVoucher.expiry) : false;

  return (
    <>
      <Script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js" onLoad={() => setQrReady(true)} />
      <Script src="https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js" onLoad={() => setScannerReady(true)} />

      <div id="voucher-app">
        <div className="wallet-status-bar">
          <div>
            <div className="status-info">
              <div className={`status-dot ${wallet.publicKey ? 'connected' : wallet.connecting ? 'connecting' : ''}`} />
              <span>
                {wallet.publicKey
                  ? `Connected: ${wallet.publicKey.slice(0, 6)}...${wallet.publicKey.slice(-4)}`
                  : wallet.connecting
                    ? 'Connecting Freighter...'
                    : 'Freighter not connected'}
              </span>
            </div>
            {wallet.error && <div className="wallet-note">{wallet.error}</div>}
          </div>
          <button type="button" className="connect-btn" onClick={syncWalletAddress} disabled={wallet.connecting}>
            {wallet.publicKey ? 'Use Wallet' : 'Sync Wallet'}
          </button>
        </div>

        <div className="nav">
          {(['create', 'redeem', 'history'] as PageName[]).map((page) => (
            <button
              key={page}
              className={`nav-btn ${activePage === page ? 'active' : ''}`}
              onClick={() => setActivePage(page)}
            >
              {page[0].toUpperCase() + page.slice(1)}
            </button>
          ))}
        </div>

        {activePage === 'create' && (
          <div className="page active">
            <div className="card">
              <p className="section-label">Voucher details</p>
              <div className="form-row">
                <div className="form-group">
                  <label>Amount (PHP)</label>
                  <input type="number" value={amount} min="1" onChange={(e) => setAmount(e.target.value)} />
                </div>
                <div className="form-group">
                  <label>Currency</label>
                  <select value={currency} onChange={(e) => setCurrency(e.target.value as VoucherCurrency)}>
                    <option value="PHP">PHP - Peso</option>
                    <option value="XLM">XLM - Lumens</option>
                    <option value="USDC">USDC - USD Coin</option>
                  </select>
                </div>
              </div>
              <div className="form-row">
                <div className="form-group">
                  <label>Sender name</label>
                  <input type="text" value={sender} onChange={(e) => setSender(e.target.value)} />
                </div>
                <div className="form-group">
                  <label>Recipient name</label>
                  <input type="text" value={recipient} onChange={(e) => setRecipient(e.target.value)} />
                </div>
              </div>
              <div className="form-group" style={{ marginBottom: 8 }}>
                <label>Recipient Stellar address</label>
                <input type="text" value={destAddress} onChange={(e) => setDestAddress(e.target.value)} />
              </div>
              <div className="form-group">
                <label>Expires in</label>
                <select value={expiryHours} onChange={(e) => setExpiryHours(e.target.value)}>
                  <option value="24">24 hours</option>
                  <option value="72">72 hours</option>
                  <option value="168">7 days</option>
                  <option value="720">30 days</option>
                </select>
              </div>
            </div>

            <div className="amount-display">
              <div>
                <div className="amount-label">Voucher value</div>
                <div className="amount-value">{displayAmount}</div>
                <div className="amount-currency">{currencyLabel[currency]}</div>
              </div>
            </div>

            <button className="generate-btn" onClick={generateVoucher}>
              Generate QR voucher
            </button>

            <div className={`qr-result ${lastVoucher ? 'show' : ''}`}>
              {lastVoucher && (
                <>
                  <div className="voucher-card">
                    <div className="voucher-header">
                      <span className="voucher-title">Remittance voucher</span>
                      <span className="voucher-tag">{lastVoucher.id}</span>
                    </div>
                    <div className="voucher-body">
                      <div className="qr-display-wrap" ref={qrWrapRef} />
                      <div className="voucher-meta">
                        <div className="meta-row"><div className="meta-key">Amount</div><div className="meta-val big">{formatAmount(lastVoucher)}</div></div>
                        <div className="meta-row"><div className="meta-key">Recipient</div><div className="meta-val">{lastVoucher.recipient}</div></div>
                        <div className="meta-row"><div className="meta-key">Stellar address</div><div className="meta-val mono">{shortenAddress(lastVoucher.destAddress)}</div></div>
                        <div className="meta-row"><div className="meta-key">Sender</div><div className="meta-val">{lastVoucher.sender}</div></div>
                      </div>
                    </div>
                    <div className="voucher-footer">
                      <span className="status-badge">{lastVoucher.realXdr ? 'Real XDR' : 'Demo'}</span>
                      <span className="expiry-text">
                        Expires {new Date(lastVoucher.expiry).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                  </div>
                  <div className="xdr-box">
                    <div className="xdr-label">Pre-signed XDR (Stellar transaction envelope)</div>
                    <div className="xdr-value">{lastVoucher.xdr}</div>
                  </div>
                  <button className="download-btn-full" onClick={downloadVoucherJPEG}>Download QR as JPEG</button>
                </>
              )}
            </div>
            {generateError && (
              <div className="result-panel error show">
                <div className="result-title">Could not generate QR</div>
                <div className="result-detail">{generateError}</div>
              </div>
            )}
          </div>
        )}

        {activePage === 'redeem' && (
          <div className="page active">
            <div className="card">
              <p className="section-label">Drop QR image or enter code</p>
              <div
                className="drop-zone"
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const file = e.dataTransfer.files[0];
                  if (file) processQRImage(file);
                }}
              >
                <input
                  type="file"
                  className="drop-file-input"
                  accept="image/*"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) processQRImage(file);
                    e.target.value = '';
                  }}
                />
                <div className="drop-title">Drop QR image here</div>
                <div className="drop-sub">Drag & drop or click to browse a voucher QR image</div>
                <span className="browse-btn">Browse image</span>
              </div>
              <div className={`processing-row ${redeemState === 'processing' ? 'show' : ''}`}>
                <div className="spinner" />
                <span>Reading QR code...</span>
              </div>
              <div className="or-divider">or enter voucher code manually</div>
              <div className="manual-input-row">
                <input type="text" value={manualCode} placeholder="VCH-XXXX-XXXX" onChange={(e) => setManualCode(e.target.value)} />
                <button className="redeem-btn" onClick={() => redeemByCode(manualCode)}>Look up</button>
              </div>
            </div>

            {pendingVoucher && (redeemState === 'found' || redeemState === 'submitting') && (
              <div className="found-panel show">
                <div className="found-header">
                  <span className="found-header-text">Voucher found</span>
                  <span className="found-header-sub">{isRedeemed ? 'Already redeemed' : isExpired ? 'Expired' : 'Pending'}</span>
                </div>
                <div className="found-body">
                  <div className="found-fields">
                    <div className="found-field"><label>Amount</label><div className="fval big">{formatAmount(pendingVoucher)}</div></div>
                    <div className="found-field"><label>Currency</label><div className="fval">{currencyLong[pendingVoucher.currency]}</div></div>
                    <div className="found-field"><label>Sender</label><div className="fval">{pendingVoucher.sender}</div></div>
                    <div className="found-field"><label>Recipient</label><div className="fval">{pendingVoucher.recipient}</div></div>
                    <div className="found-field full"><label>Voucher ID</label><div className="fval mono">{pendingVoucher.id}</div></div>
                    <div className="found-field full"><label>Stellar address</label><div className="fval mono">{pendingVoucher.destAddress}</div></div>
                    <div className="found-field full"><label>Expires</label><div className="fval">{new Date(pendingVoucher.expiry).toLocaleString('en-PH')}</div></div>
                  </div>
                  <div className="xdr-preview">
                    <div className="xdr-label">Pre-signed XDR envelope</div>
                    <div className="xdr-text">{pendingVoucher.xdr}</div>
                  </div>
                  <div className={`submitting-row ${redeemState === 'submitting' ? 'show' : ''}`}>
                    <div className="spinner" />
                    <span>{pendingVoucher.realXdr ? 'Submitting to Stellar network...' : 'Simulating demo redemption...'}</span>
                  </div>
                  <button className="submit-btn" onClick={submitToStellar} disabled={isRedeemed || isExpired || redeemState === 'submitting'}>
                    {isRedeemed ? 'Already redeemed' : isExpired ? 'Voucher expired' : 'Submit to Stellar network'}
                  </button>
                </div>
              </div>
            )}

            {pendingVoucher && redeemState === 'confirmed' && (
              <div className="confirmed-panel show">
                <div className="result-title" style={{ color: '#16a34a', marginBottom: 5 }}>Transfer complete!</div>
                <div style={{ fontSize: 12, color: 'var(--text2)', marginBottom: 10 }}>
                  {formatAmount(pendingVoucher)} sent to {pendingVoucher.recipient}&apos;s Stellar wallet
                </div>
                <div style={{ fontFamily: 'monospace', fontSize: 9, color: 'var(--text2)' }}>TX: {txHash}</div>
                <button className="small-action-btn" onClick={resetRedeem}>Redeem another</button>
              </div>
            )}

            {redeemState === 'error' && (
              <div className="result-panel error show">
                <div className="result-title">Could not read voucher</div>
                <div className="result-detail">{redeemError}</div>
              </div>
            )}
          </div>
        )}

        {activePage === 'history' && (
          <div className="page active">
            <p className="section-label">Recent vouchers</p>
            <div className="history-list">
              {!history.length && (
                <div style={{ color: 'var(--text2)', fontSize: 12, textAlign: 'center', padding: '1.5rem' }}>
                  No vouchers yet. Create one to get started.
                </div>
              )}
              {history.map((item) => (
                <div className="history-item" key={item.id}>
                  <div className={`history-dot ${item.status === 'redeemed' ? 'redeemed' : ''}`} />
                  <div className="history-info">
                    <div className="history-id">{item.id}</div>
                    <div className="history-amount">{formatAmount(item)} - {item.recipient}</div>
                  </div>
                  <span className={`status-badge ${item.status === 'redeemed' ? 'redeemed' : ''}`}>
                    {item.status === 'redeemed' ? 'Redeemed' : 'Pending'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <canvas ref={exportCanvasRef} style={{ display: 'none' }} />
      <canvas ref={decodeCanvasRef} style={{ display: 'none' }} />
      <canvas ref={hiResCanvasRef} style={{ display: 'none' }} />
    </>
  );
}

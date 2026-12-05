import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { RefreshCw } from 'lucide-react';
import { 
  PortfolioAsset, 
  AssetTransaction,
  ExchangeRates, 
  Currency, 
  TimeRange,
  PortfolioSnapshot
} from './types/portfolio';
import { Navbar } from './components/Navbar';
import { PortfolioTrendChart } from './components/PortfolioTrendChart';
import { SummaryPanel, AllocationPanel } from './components/PortfolioSidebar';
import { AssetTable } from './components/AssetTable';
import { AssetModal } from './components/AssetModal';
import { QuickPriceModal } from './components/QuickPriceModal';
import { ExportModal } from './components/ExportModal';
import { EmptyState } from './components/EmptyState';
import { DEMO_PORTFOLIO_ASSETS } from './data/demoPortfolio';
import { 
  fetchLiveExchangeRates, 
  batchUpdatePortfolioPrices, 
  fetchFundFxExposure,
  fetchStockQuote,
  fetchMarketIndices,
  mergeMarketIndices,
  MarketIndex,
  hasPlaceholderName,
  needsFxExposure,
  tidyAssetName,
  DEFAULT_EXCHANGE_RATES,
  pickRates,
  describeRates,
} from './services/marketDataService';
import { 
  calculatePortfolioTotals, 
  calculateCategorySummaries, 
  calculateCurrencySummaries,
  calculateUnitPrices,
} from './utils/portfolioCalculations';
import {
  buildTrendSeries,
  calculateAssetDayChanges,
  calculateDailyChange,
  sanitizeSnapshots,
  upsertTodaySnapshot,
} from './utils/snapshots';
import { getCashUnitPrice } from './utils/currency';
import { withDepositPrice } from './utils/deposit';
import { getAssetDisplay } from './utils/goldCalculations';
import { applyTransactions, ensureTransactions, TransactionError } from './utils/transactions';
import { TransactionModal } from './components/TransactionModal';
import { PortfolioControls } from './components/PortfolioSwitcher';
import { DriveSyncModal } from './components/DriveSyncModal';
import { DriveSync, useDriveSync } from './hooks/useDriveSync';
import {
  PortfolioMeta,
  cleanPortfolioName,
  createPortfolio,
  deletePortfolioData,
  loadActivePortfolioId,
  loadPortfolioList,
  portfolioStorageKeys,
  saveActivePortfolioId,
  savePortfolioList,
} from './utils/portfolios';

const RATES_STORAGE_KEY = 'my_personal_portfolio_rates';
const INDICES_STORAGE_KEY = 'my_personal_portfolio_indices';
/** The header indices are reloaded when older than this and the page is in view */
const INDICES_REFRESH_MS = 5 * 60_000;

/** Lists the portfolios and switches between them; each one gets a fresh PortfolioApp */
export default function App() {
  const [portfolios, setPortfolios] = useState<PortfolioMeta[]>(() => loadPortfolioList());
  const [activeId, setActiveId] = useState<string>(() => loadActivePortfolioId(portfolios));
  // Bumped when Drive sync replaced the stored data, so the open portfolio reloads it
  const [dataVersion, setDataVersion] = useState(0);
  const [isSyncOpen, setIsSyncOpen] = useState(false);

  const sync = useDriveSync(() => {
    const list = loadPortfolioList();
    setPortfolios(list);
    setActiveId((id) => (list.some((p) => p.id === id) ? id : list[0].id));
    setDataVersion((v) => v + 1);
  });

  // The first sync of a browser that already has data asks which side to keep
  useEffect(() => {
    if (sync.status === 'choice') setIsSyncOpen(true);
  }, [sync.status]);

  useEffect(() => {
    savePortfolioList(portfolios);
    sync.notifyChange();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [portfolios]);
  useEffect(() => saveActivePortfolioId(activeId), [activeId]);

  const controls: PortfolioControls = {
    portfolios,
    activeId,
    onSelect: setActiveId,
    onCreate: (name) => {
      const created = createPortfolio(name, portfolios);
      setPortfolios((prev) => [...prev, created]);
      setActiveId(created.id);
    },
    onRename: (id, name) => {
      const clean = cleanPortfolioName(name);
      if (!clean) return;
      setPortfolios((prev) => prev.map((p) => (p.id === id ? { ...p, name: clean } : p)));
    },
    onDelete: (id) => {
      if (portfolios.length <= 1) return;
      const rest = portfolios.filter((p) => p.id !== id);
      deletePortfolioData(id);
      setPortfolios(rest);
      if (id === activeId) setActiveId(rest[0].id);
    },
  };

  const active = portfolios.find((p) => p.id === activeId) ?? portfolios[0];
  return (
    <>
      <PortfolioApp
        key={`${active.id}:${dataVersion}`}
        portfolio={active}
        controls={controls}
        sync={sync}
        onOpenSync={() => setIsSyncOpen(true)}
      />
      <DriveSyncModal isOpen={isSyncOpen} onClose={() => setIsSyncOpen(false)} sync={sync} />
    </>
  );
}

interface PortfolioAppProps {
  portfolio: PortfolioMeta;
  controls: PortfolioControls;
  sync: DriveSync;
  onOpenSync: () => void;
}

function PortfolioApp({ portfolio, controls, sync, onOpenSync }: PortfolioAppProps) {
  const { notifyChange } = sync;
  const { assets: STORAGE_KEY, snapshots: SNAPSHOTS_STORAGE_KEY } = portfolioStorageKeys(portfolio.id);
  // 1. Assets State (Local-first)
  const [assets, setAssets] = useState<PortfolioAsset[]>(() => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        // Older data has no transaction history; give each asset an opening BUY
        if (Array.isArray(parsed)) return parsed.map(ensureTransactions);
      }
    } catch (e) {
      console.error('Failed to load portfolio from localStorage', e);
    }
    // Starts empty as per user preference (Turn 1 clarification)
    return [];
  });

  // 2. Exchange Rates State
  const [rates, setRates] = useState<ExchangeRates>(() => {
    try {
      const stored = localStorage.getItem(RATES_STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed && typeof parsed.GRAM_GOLD_TRY === 'number' && parsed.GRAM_GOLD_TRY > 5000) {
          return parsed;
        }
      }
    } catch {}
    return DEFAULT_EXCHANGE_RATES;
  });

  const ratesRef = useRef(rates);
  ratesRef.current = rates;

  // 2a. Market indices shown in the header (last values kept for a quick first paint)
  const [indices, setIndices] = useState<MarketIndex[]>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem(INDICES_STORAGE_KEY) || '[]');
      return mergeMarketIndices(Array.isArray(parsed) ? parsed : [], []);
    } catch {
      return [];
    }
  });

  // 2b. Daily value history (one snapshot per day)
  const [snapshots, setSnapshots] = useState<PortfolioSnapshot[]>(() => {
    try {
      return sanitizeSnapshots(JSON.parse(localStorage.getItem(SNAPSHOTS_STORAGE_KEY) || '[]'));
    } catch {
      return [];
    }
  });

  // 3. UI Configuration States
  const [baseCurrency, setBaseCurrency] = useState<Currency>('TRY');
  const [selectedRange, setSelectedRange] = useState<TimeRange>('1M');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // 4. Modals State
  const [isAssetModalOpen, setIsAssetModalOpen] = useState(false);
  const [editingAsset, setEditingAsset] = useState<PortfolioAsset | null>(null);
  const [quickPriceAsset, setQuickPriceAsset] = useState<PortfolioAsset | null>(null);
  const [transactionAssetId, setTransactionAssetId] = useState<string | null>(null);
  const transactionAsset = assets.find((a) => a.id === transactionAssetId) ?? null;
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);

  // Toast Helper
  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  }, []);

  // Save to LocalStorage on changes
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(assets));
    } catch (e) {
      console.error('Failed to save portfolio to localStorage', e);
    }
    notifyChange();
  }, [assets]);

  useEffect(() => {
    try {
      localStorage.setItem(RATES_STORAGE_KEY, JSON.stringify(rates));
    } catch {}
  }, [rates]);

  useEffect(() => {
    try {
      localStorage.setItem(INDICES_STORAGE_KEY, JSON.stringify(indices));
    } catch {}
  }, [indices]);

  const refreshIndices = useCallback(async () => {
    const fresh = await fetchMarketIndices();
    setIndices((prev) => mergeMarketIndices(fresh, prev));
  }, []);

  // A phone brings a backgrounded tab back without reloading it, so a strip
  // loaded yesterday would still show yesterday's moves. Refresh it on load,
  // when the page comes back into view, and every few minutes while it's shown.
  useEffect(() => {
    let lastLoad = 0;
    const load = () => {
      lastLoad = Date.now();
      refreshIndices();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastLoad > INDICES_REFRESH_MS) load();
    };
    load();
    const timer = setInterval(onVisible, 60_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshIndices]);

  useEffect(() => {
    try {
      localStorage.setItem(SNAPSHOTS_STORAGE_KEY, JSON.stringify(snapshots));
    } catch {}
    notifyChange();
  }, [snapshots]);

  // Deposits earn interest by the calendar, so bring them up to today on load
  useEffect(() => {
    setAssets((prev) => (prev.some((a) => a.deposit) ? prev.map((a) => withDepositPrice(a)) : prev));
  }, []);

  // Initial Market Rates Fetch on Mount
  useEffect(() => {
    let mounted = true;
    const initRates = async () => {
      try {
        const fetched = await fetchLiveExchangeRates();
        if (mounted) {
          const liveRates = pickRates(ratesRef.current, fetched);
          setRates(liveRates);
          // Immediately sync cash holdings with live rates
          setAssets((prevAssets) =>
            prevAssets.map((asset) => {
              if (asset.category !== 'CASH' || asset.deposit) return asset;
              const price = getCashUnitPrice(asset, liveRates);
              if (price === null || price <= 0) return asset;
              return { ...asset, currentPrice: price, lastUpdated: new Date().toISOString() };
            })
          );
        }
      } catch (err) {
        console.warn('Initial rates fetch failed, using cached/defaults', err);
      }
    };
    initRates();
    return () => {
      mounted = false;
    };
  }, []);

  // On startup, load missing or week-old fund foreign-currency shares and the
  // real names of stocks/funds entered by code only, so neither waits for a
  // manual price refresh
  useEffect(() => {
    let mounted = true;
    const todo = assets.filter((a) => needsFxExposure(a) || hasPlaceholderName(a));
    if (todo.length === 0) return;
    type Found = { fxPct?: number; name?: string } | null;
    Promise.all(
      todo.map(async (a): Promise<[string, Found]> => {
        if (a.category === 'TEFAS' || a.category === 'BEFAS') {
          const fx = await fetchFundFxExposure(a.symbol, a.category === 'BEFAS' ? 'EMK' : 'YAT');
          return [a.id, fx ? { fxPct: fx.fxPct, name: fx.name } : null];
        }
        const sym = a.category === 'BIST' && !/\.IS$/i.test(a.symbol) ? `${a.symbol}.IS` : a.symbol;
        const quote = await fetchStockQuote(sym);
        return [a.id, quote?.name ? { name: quote.name } : null];
      })
    ).then((results) => {
      const byId = new Map(results.filter((r) => r[1] !== null));
      if (!mounted || byId.size === 0) return;
      const fetchedAt = new Date().toISOString();
      setAssets((prev) =>
        prev.map((a) => {
          const found = byId.get(a.id);
          if (!found) return a;
          let next = a;
          if (found.fxPct !== undefined) next = { ...next, fxExposurePct: found.fxPct, fxExposureUpdatedAt: fetchedAt };
          if (found.name && hasPlaceholderName(a)) next = { ...next, name: tidyAssetName(found.name) };
          return next;
        })
      );
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Live Prices Batch Refresh
  const handleRefreshPrices = async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    showToast('Canlı piyasa verileri taranıyor...');

    try {
      // 1. Refresh exchange rates (indices load alongside, they don't affect asset values)
      refreshIndices();
      const newRates = pickRates(rates, await fetchLiveExchangeRates());
      setRates(newRates);

      // 2. Refresh assets if any
      if (assets.length > 0) {
        const result = await batchUpdatePortfolioPrices(assets, newRates);
        setAssets(result.updatedAssets);
        showToast(
          result.failedCount > 0
            ? `${result.updatedCount} varlık güncellendi, ${result.failedCount} varlığın fiyatı alınamadı (son fiyat korunuyor).`
            : `Piyasalar güncellendi! (${result.updatedCount} varlık güncellendi)`
        );
      } else {
        showToast('Döviz kurları ve altın fiyatları güncellendi!');
      }
    } catch (err) {
      console.error('Error refreshing prices', err);
      showToast('Piyasa kurları güncellenirken hata oluştu, son fiyatlar korunuyor.');
    } finally {
      setIsRefreshing(false);
    }
  };

  // Add / Edit Asset Save Handler
  const handleSaveAsset = (assetData: Omit<PortfolioAsset, 'id'>, existingId?: string) => {
    if (existingId) {
      setAssets((prev) =>
        prev.map((a) => {
          if (a.id !== existingId) return a;
          const updated: PortfolioAsset = { ...a, ...assetData, id: existingId, priceStale: false };
          // A different fund code means the stored foreign-currency share no longer applies
          if (updated.symbol !== a.symbol || updated.category !== a.category) {
            delete updated.fxExposurePct;
            delete updated.fxExposureUpdatedAt;
            delete updated.priceFetchedAt;
          }
          const txs = a.transactions ?? [];
          if (txs.length > 1) {
            // Quantity and cost are managed by transactions; keep them authoritative
            return applyTransactions(updated, txs);
          }
          // Only the opening entry: editing quantity/cost rewrites it (keeping its date)
          const opening = txs[0] ?? ensureTransactions({ ...updated, transactions: [] }).transactions![0];
          return applyTransactions(updated, [
            { ...opening, type: 'BUY', quantity: assetData.quantity, price: assetData.costPrice },
          ]);
        })
      );
      showToast(`${getAssetDisplay(assetData).title} başarıyla güncellendi.`);
    } else {
      const newAsset: PortfolioAsset = ensureTransactions({
        ...assetData,
        id: `asset_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      });
      setAssets((prev) => [newAsset, ...prev]);
      showToast(`${getAssetDisplay(assetData).title} portföye eklendi.`);
    }
    setEditingAsset(null);
  };

  // Delete Asset
  const handleDeleteAsset = (id: string) => {
    const asset = assets.find((a) => a.id === id);
    if (!asset) return;

    const { title, subtitle } = getAssetDisplay(asset);
    if (window.confirm(`"${title} - ${subtitle}" varlığını portföyden silmek istediğinize emin misiniz?`)) {
      setAssets((prev) => prev.filter((a) => a.id !== id));
      showToast(`${title} portföyden kaldırıldı.`);
    }
  };

  // Buy / sell transactions. Returns an error message instead of saving if
  // the history would become invalid (e.g. selling more than held).
  const updateTransactions = (
    assetId: string,
    change: (txs: AssetTransaction[]) => AssetTransaction[],
    successMessage: string
  ): string | null => {
    const asset = assets.find((a) => a.id === assetId);
    if (!asset) return 'Varlık bulunamadı.';
    let updated: PortfolioAsset;
    try {
      updated = applyTransactions(asset, change(asset.transactions ?? []));
    } catch (err) {
      if (err instanceof TransactionError) return err.message;
      throw err;
    }
    setAssets((prev) => prev.map((a) => (a.id === assetId ? updated : a)));
    showToast(successMessage);
    return null;
  };

  const handleAddTransaction = (assetId: string, tx: AssetTransaction) =>
    updateTransactions(
      assetId,
      (txs) => [...txs, tx],
      tx.type === 'BUY' ? 'Alış işlemi eklendi.' : 'Satış işlemi eklendi.'
    );

  const handleDeleteTransaction = (assetId: string, txId: string) =>
    updateTransactions(assetId, (txs) => txs.filter((t) => t.id !== txId), 'İşlem silindi.');

  // Quick Price Override
  const handleSaveQuickPrice = (assetId: string, newPrice: number) => {
    setAssets((prev) =>
      prev.map((a) =>
        a.id === assetId
          ? { ...a, currentPrice: newPrice, lastUpdated: new Date().toISOString(), priceStale: false }
          : a
      )
    );
    showToast('Fiyat güncellendi.');
  };

  // Load Demo Portfolio (Helper)
  const handleLoadDemoPortfolio = () => {
    const synced = DEMO_PORTFOLIO_ASSETS.map((asset) => {
      if (asset.id === 'demo_12') {
        return {
          ...asset,
          currentPrice: rates.USD_TRY || 49.75,
          lastUpdated: new Date().toISOString(),
        };
      }
      return asset;
    }).map(ensureTransactions);
    setAssets(synced);
    // Demo values shouldn't mix into a real value history
    setSnapshots([]);
    showToast('Örnek yatırım varlıkları güncel kurlarla yüklendi!');
  };

  // JSON Import
  const handleImportAssets = (imported: PortfolioAsset[], importedSnapshots: PortfolioSnapshot[]) => {
    setAssets(imported);
    setSnapshots(importedSnapshots);
    showToast(`${imported.length} adet varlık içe aktarıldı!`);
  };

  // Calculations
  const totals = useMemo(() => {
    return calculatePortfolioTotals(assets, rates);
  }, [assets, rates]);

  const categorySummaries = useMemo(() => {
    return calculateCategorySummaries(assets, rates);
  }, [assets, rates]);

  const currencySummaries = useMemo(() => {
    return calculateCurrencySummaries(assets, rates);
  }, [assets, rates]);

  const unitPrices = useMemo(() => calculateUnitPrices(assets, rates), [assets, rates]);

  // Record today's value (and each asset's unit price) whenever it changes
  useEffect(() => {
    if (assets.length === 0) return;
    setSnapshots((prev) => upsertTodaySnapshot(prev, totals, new Date(), unitPrices));
  }, [assets.length, totals, unitPrices]);

  const dailyChange = useMemo(() => calculateDailyChange(snapshots, totals), [snapshots, totals]);

  const dayChanges = useMemo(
    () => calculateAssetDayChanges(snapshots, unitPrices, baseCurrency === 'TRY' ? 'TRY' : 'USD'),
    [snapshots, unitPrices, baseCurrency]
  );

  const trendData = useMemo(
    () => buildTrendSeries(snapshots, totals, selectedRange),
    [snapshots, totals, selectedRange]
  );

  const sparkData = useMemo(() => buildTrendSeries(snapshots, totals, '1M'), [snapshots, totals]);

  const staleCount = assets.filter((a) => a.priceStale && a.quantity > 0).length;

  const ratesInfo = describeRates(rates);

  return (
    <div className="min-h-screen bg-[#090d16] text-slate-100 flex flex-col selection:bg-indigo-500 selection:text-white">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-4 inset-x-4 sm:inset-x-auto sm:bottom-6 sm:right-6 z-50 mb-[env(safe-area-inset-bottom)] bg-slate-900 border border-indigo-500/50 text-white px-4 py-2.5 rounded-xl shadow-2xl text-sm font-medium flex items-center gap-2">
          <span className="w-2 h-2 rounded-full bg-indigo-400" />
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Page heading for search engines and screen readers; the navbar shows the visible brand */}
      <h1 className="sr-only">Sanal Portföy: yatırım portföyü takibi</h1>

      {/* Top Navigation Bar */}
      <Navbar
        rates={rates}
        indices={indices}
        isRefreshing={isRefreshing}
        onRefresh={handleRefreshPrices}
        onOpenAddModal={() => {
          setEditingAsset(null);
          setIsAssetModalOpen(true);
        }}
        onOpenExportModal={() => setIsExportModalOpen(true)}
        portfolioControls={controls}
        sync={sync}
        onOpenSync={onOpenSync}
      />

      {assets.length === 0 ? (
        <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-4 sm:py-8">
          <div className="pt-6">
            <EmptyState
              onAddFirstAsset={() => {
                setEditingAsset(null);
                setIsAssetModalOpen(true);
              }}
              onLoadDemoPortfolio={handleLoadDemoPortfolio}
            />
          </div>
        </main>
      ) : (
        <div className="flex-1 w-full max-w-[1600px] mx-auto xl:grid xl:grid-cols-[22rem_minmax(0,1fr)]">
          {/* Left panel from xl up (stacked above the table below that): summary always, allocation only when wide */}
          <aside className="xl:border-r border-slate-800 bg-[#0b111e] xl:bg-transparent">
            <div className="xl:sticky xl:top-[var(--nav-h,4rem)] xl:max-h-[calc(100vh-var(--nav-h,4rem))] xl:overflow-y-auto no-scrollbar px-4 sm:px-6 lg:px-8 xl:px-6 py-5 space-y-6">
              <SummaryPanel
                totals={totals}
                dailyChange={dailyChange}
                baseCurrency={baseCurrency}
                onToggleCurrency={setBaseCurrency}
                sparkData={sparkData}
                staleCount={staleCount}
              />
              <div className="hidden xl:block border-t border-slate-800 pt-5">
                <AllocationPanel
                  categorySummaries={categorySummaries}
                  currencySummaries={currencySummaries}
                  baseCurrency={baseCurrency}
                />
              </div>
            </div>
          </aside>

          <main className="min-w-0 px-4 sm:px-6 lg:px-8 py-4 sm:py-5 space-y-4 sm:space-y-6">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-baseline gap-3 min-w-0">
                <h2 className="text-lg font-semibold text-white">Varlıklar</h2>
                <span className="text-sm text-slate-500 tabular-nums truncate">
                  {totals.assetCount} açık pozisyon
                  {ratesInfo && (
                    <span className={ratesInfo.stale ? 'text-amber-400' : undefined} title={ratesInfo.title}>
                      {` · kurlar ${ratesInfo.time}`}
                      {ratesInfo.stale ? ` (${ratesInfo.ageText})` : ''}
                    </span>
                  )}
                </span>
              </div>
              <button
                onClick={handleRefreshPrices}
                disabled={isRefreshing}
                className="shrink-0 inline-flex items-center gap-2 h-8 px-3 text-sm font-medium text-slate-200 bg-slate-900 hover:bg-slate-800 border border-slate-800 rounded-lg transition-colors"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin text-indigo-400' : 'text-slate-400'}`} />
                <span className="hidden sm:inline">{isRefreshing ? 'Güncelleniyor...' : 'Fiyatları güncelle'}</span>
              </button>
            </div>

            <AssetTable
              assets={assets}
              rates={rates}
              baseCurrency={baseCurrency}
              dayChanges={dayChanges}
              onEditAsset={(asset) => {
                setEditingAsset(asset);
                setIsAssetModalOpen(true);
              }}
              onQuickPriceEdit={(asset) => setQuickPriceAsset(asset)}
              onOpenTransactions={(asset) => setTransactionAssetId(asset.id)}
              onDeleteAsset={handleDeleteAsset}
            />

            <PortfolioTrendChart
              data={trendData}
              selectedRange={selectedRange}
              onRangeChange={setSelectedRange}
              baseCurrency={baseCurrency}
              hasAssets={assets.length > 0}
            />

            <section className="xl:hidden bg-[#0f172a] border border-slate-800 rounded-2xl p-4">
              <AllocationPanel
                categorySummaries={categorySummaries}
                currencySummaries={currencySummaries}
                baseCurrency={baseCurrency}
              />
            </section>
          </main>
        </div>
      )}

      {/* Footer */}
      <footer className="border-t border-slate-900 bg-[#090d16] py-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-xs text-slate-500">
        <div className="max-w-[1600px] mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="flex flex-wrap items-center justify-center gap-2 text-center">
            <span className="font-bold text-slate-400">PORTFÖYÜM</span>
            <span>·</span>
            <span>Kişisel Yatırım ve Portföy Takip Platformu</span>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1">
            <button
              onClick={() => setIsExportModalOpen(true)}
              className="text-slate-400 hover:text-slate-200 transition-colors"
            >
              JSON Yedek
            </button>
            <span>·</span>
            <span>
              {sync.status === 'off' || sync.status === 'unavailable' ? (
                'Veriler yerel tarayıcınızda (localStorage) saklanır'
              ) : (
                <button onClick={onOpenSync} className="hover:text-slate-300 transition-colors">
                  Veriler Google Drive ile eşitleniyor{sync.email ? ` (${sync.email})` : ''}
                </button>
              )}
            </span>
          </div>
        </div>
      </footer>

      {/* Modals */}
      <AssetModal
        isOpen={isAssetModalOpen}
        onClose={() => {
          setIsAssetModalOpen(false);
          setEditingAsset(null);
        }}
        onSave={handleSaveAsset}
        editingAsset={editingAsset}
        rates={rates}
      />

      <TransactionModal
        asset={transactionAsset}
        rates={rates}
        onClose={() => setTransactionAssetId(null)}
        onAddTransaction={handleAddTransaction}
        onDeleteTransaction={handleDeleteTransaction}
      />

      <QuickPriceModal
        isOpen={quickPriceAsset !== null}
        asset={quickPriceAsset}
        onClose={() => setQuickPriceAsset(null)}
        onSavePrice={handleSaveQuickPrice}
      />

      <ExportModal
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        assets={assets}
        rates={rates}
        snapshots={snapshots}
        portfolioName={portfolio.name}
        onImportAssets={handleImportAssets}
      />
    </div>
  );
}

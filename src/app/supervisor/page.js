"use client";
import { useState, useEffect } from "react";
import { supabase } from "@/lib/supabaseClient";
import { SUPERVISOR_WHITELIST, isSupervisorWhitelisted } from "@/lib/accessControl";
import { useActiveSession } from "@/lib/useActiveSession";
import { loadAllCached, saveCachedTable, isFresh, formatSavedAt } from "@/lib/dataCache";
import Chart from "chart.js/auto";
import * as XLSX from "xlsx";

// ==================================================================
// NORMALISASI NAMA: kunci pembanding SELALU uppercase & rapat spasi,
// supaya "HUSNITA FEBIANA" dan "Husnita Febiana" dikenali sebagai
// orang yang sama, dan perubahan ID Swipe (mis. Ahmad Irfandi:
// 8001593 -> 8002017) tidak lagi memecah data orang yang sama
// menjadi 2 baris/nama terpisah saat dibandingkan Sales Member vs
// Sales Hourly.
// ==================================================================
function normName(s) {
  return String(s || "").trim().toUpperCase().replace(/\s+/g, " ");
}

function toTitleCase(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// DEDUPE baris dobel pada tabel sales (member & hourly). Key sama seperti dedupe
// di profil per-karyawan (modal) supaya panel Sales Ratio & profil menampilkan
// angka yang konsisten — baris dobel dari sheet (sisa sync ganda / varian baris
// untuk hari yang sama) tidak lagi terhitung dua kali.
function dedupeSalesRows(rows) {
  const seen = new Set();
  return (rows || []).filter(r => {
    const key = [r.tanggal, r.nama, r.id_swipe, r.total_sales, r.count_transaksi, r.periode].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// DEDUPE baris dobel pada tabel PWP Kasir. Key memakai normName(nama) supaya
// duplikat dengan beda kapitalisasi/spasi tetap dianggap baris yang sama —
// grouping panel memang pakai normName, jadi dedupe dengan nama RAW bisa
// bocor dan membuat total dobel. Dipakai di 4 tempat: panel global,
// profil karyawan, jawaban AI/asisten, dan export Excel.
function dedupePwpRows(rows) {
  const seen = new Set();
  return (rows || []).filter(r => {
    const key = [normName(r.nama), r.tanggal, r.sku_produk, r.nama_barang, r.qty, r.periode].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
 
// Hanya nama-nama ini yang boleh login ke Panel Supervisor (dicocokkan dari kolom
// "nama" di tabel nik, lowercase & trim supaya tidak sensitif kapitalisasi/spasi)

export default function SupervisorDashboard() {
  const [isSyncMenuOpen, setIsSyncMenuOpen] = useState(false);
  const [activePanel, setActivePanel] = useState("dir"); 
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [syncStatus, setSyncStatus] = useState({ loading: false, message: "", success: null });
  const [isSupervisorLoggedIn, setIsSupervisorLoggedIn] = useState(false);
  const [supervisorUser, setSupervisorUser] = useState(null);
  useActiveSession(supervisorUser, setSupervisorUser, setIsSupervisorLoggedIn);
  const [supNik, setSupNik] = useState("");
  const [supPassword, setSupPassword] = useState("");
  const [supLoginError, setSupLoginError] = useState("");
  const [supLoginLoading, setSupLoginLoading] = useState(false);

  
  const [allKaryawan, setAllKaryawan] = useState([]);
  const [rawShortage, setRawShortage] = useState([]);
  const [rawEcobag, setRawEcobag] = useState([]);
  const [rawMember, setRawMember] = useState([]);
  const [rawSakit, setRawSakit] = useState([]);
  const [rawSpBa, setRawSpBa] = useState([]);
  const [rawSalesMember, setRawSalesMember] = useState([]);
  const [rawSalesHourly, setRawSalesHourly] = useState([]);
  const [rawPwp, setRawPwp] = useState([]);

  // LOADING BERTAHAP: direktori dulu, tabel lain menyusul.
  // loadStage = teks status; loadedTables = daftar tabel yang sudah termuat; loadErrors = tabel gagal + tombol coba lagi.
  const [loadStage, setLoadStage] = useState("");
  const [loadedTables, setLoadedTables] = useState([]);
  const [loadErrors, setLoadErrors] = useState({});

  // CACHE (IndexedDB): info banner "tampil dari cache" — { saved, refreshing }
  const [cacheInfo, setCacheInfo] = useState(null);


  // FILTER UNTUK PANEL GLOBAL (Shortage, Ecobag, dll)
  const [searchNama, setSearchNama] = useState("");
  const [filterBulan, setFilterBulan] = useState("");
  const [filterTipe, setFilterTipe] = useState("");
  const [showL, setShowL] = useState(true);
  const [showM, setShowM] = useState(true);
  const [showS, setShowS] = useState(true);

  // SORT UNTUK HEADER TABEL PANEL GLOBAL (klik header total = ascending/descending)
  const [sortConfig, setSortConfig] = useState({ key: null, direction: "desc" });

  // FILTER KHUSUS DIREKTORI STAFF
  const [dirSearch, setDirSearch] = useState("");
  const [dirStatus, setDirStatus] = useState("");
  const [dirUnder, setDirUnder] = useState("");

  const [selectedKaryawan, setSelectedKaryawan] = useState(null);
  const [empMenu, setEmpMenu] = useState("shortage");
  const [empStats, setEmpStats] = useState({ member: 0, ecobag: 0, shortage: 0, sp: 0, sakit: 0, salesRatio: null, pwp: 0 });
  const [empHistory, setEmpHistory] = useState({ member: [], shortage: [], ecobag: [], sakit: [], sp: [], sales: [], pwp: [] });


  const [activeModalData, setActiveModalData] = useState(null);
  const [salesChartPeriods, setSalesChartPeriods] = useState([]);
  const [salesChartData, setSalesChartData] = useState(null);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiQuery, setAiQuery] = useState("");
  const [aiAgentMode, setAiAgentMode] = useState(false);
  const [aiChat, setAiChat] = useState(() => {
    try {
      const saved = localStorage.getItem("ccm_ai_chat");
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed.slice(-50);
      }
    } catch {}
    return [];
  });
  const [aiLoading, setAiLoading] = useState(false);

  // Persist chat agar tidak hilang saat refresh/logout (hanya dihapus via tombol hapus riwayat)
  useEffect(() => {
    try {
      localStorage.setItem("ccm_ai_chat", JSON.stringify(aiChat.slice(-50)));
    } catch {}
  }, [aiChat]);

  const askAiAssistant = async (e) => {
    e.preventDefault();
    if (!aiQuery.trim() || aiLoading) return;
    const userMsg = aiQuery.trim();
    setAiQuery("");
    setAiChat(prev => [...prev, { role: 'user', text: userMsg }]);
    setAiLoading(true);
    setAiAgentMode(false);

    try {
      // ===== FASE FINAL: HYGIENE + NORMALISASI =====
      // 1) Direktori = sumber kebenaran nama. Baris sampah (nama tak terdaftar di nik)
      //    disembunyikan dari AI (dashboard tetap tampil apa adanya).
      const direktoriSet = new Set(allKaryawan.map(k => normName(k.nama)).filter(Boolean));
      const namaCanonical = {};
      const statusDirektori = {};
      allKaryawan.forEach(k => {
        if (!k.nama) return;
        namaCanonical[normName(k.nama)] = k.nama;
        statusDirektori[normName(k.nama)] = String(k.status || "").trim().toUpperCase();
      });
      const resolveAiNama = (raw) => namaCanonical[normName(raw)] || null;
      // 2) Normalisasi semua varian bulan/periode ke YYYY-MM agar filter periode tidak bocor.
      const MONTHS_ID = { januari: "01", februari: "02", maret: "03", april: "04", mei: "05", juni: "06", juli: "07", agustus: "08", september: "09", sep: "09", oktober: "10", okt: "10", november: "11", nov: "11", desember: "12", des: "12" };
      const normPeriode = (v) => {
        if (!v) return "";
        if (v instanceof Date && !isNaN(v)) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}`;
        const s = String(v).trim();
        let m = s.match(/^(20\d\d)[-\/](0[1-9]|1[0-2])/);
        if (m) return `${m[1]}-${m[2]}`;
        m = s.toLowerCase().match(/^([a-z]+)\s+(20\d\d)$/);
        if (m && MONTHS_ID[m[1]]) return `${m[2]}-${MONTHS_ID[m[1]]}`;
        m = s.match(/^(0[1-9]|1[0-2])[-\/](20\d\d)$/);
        if (m) return `${m[2]}-${m[1]}`;
        return s;
      };
      const inDirektori = (namaNorm) => direktoriSet.has(namaNorm);
      let barisKotorTerbuang = 0;

      // PRE-AGGREGATE: Hitung ringkasan data sebelum dikirim ke AI
      // Shortage per karyawan per periode
      const shortageSummary = {};
      rawShortage.forEach(r => {
        const nama = normName(r.nama || r.nama_1 || "");
        if (!inDirektori(nama)) { barisKotorTerbuang++; return; }
        const periode = normPeriode(r.periode);
        const key = nama + "|" + periode;
        if (!shortageSummary[key]) shortageSummary[key] = { nama: resolveAiNama(nama), periode, frekuensi: 0, totalShort: 0, totalOver: 0 };
        shortageSummary[key].frekuensi++;
        const pagi = parseInt(r.short_over_shift_pagi) || 0;
        const siang = parseInt(r.short_over_shift_siang) || 0;
        if (pagi < 0) shortageSummary[key].totalShort += pagi; if (pagi > 0) shortageSummary[key].totalOver += pagi;
        if (siang < 0) shortageSummary[key].totalShort += siang; if (siang > 0) shortageSummary[key].totalOver += siang;
      });

      // Member per karyawan per bulan
      const memberSummary = {};
      rawMember.forEach(r => {
        const nama = normName(r.nama);
        if (!inDirektori(nama)) { barisKotorTerbuang++; return; }
        const bulan = normPeriode(r.bulan);
        const key = nama + "|" + bulan;
        if (!memberSummary[key]) memberSummary[key] = { nama: resolveAiNama(nama), bulan, total: 0 };
        memberSummary[key].total += parseInt(r.qty) || 0;
      });

      // Ecobag per karyawan per bulan
      const ecobagSummary = {};
      rawEcobag.forEach(r => {
        const nama = normName(r.staff_name);
        if (!inDirektori(nama)) { barisKotorTerbuang++; return; }
        const bulan = normPeriode(r.year_month || r.month);
        const key = nama + "|" + bulan;
        if (!ecobagSummary[key]) ecobagSummary[key] = { nama: resolveAiNama(nama), bulan, total: 0 };
        ecobagSummary[key].total += parseInt(r.total) || 0;
      });

      // Sales ratio per karyawan per periode
      const salesSummary = {};
      rawSalesMember.forEach(r => {
        const nama = normName(r.nama);
        if (!inDirektori(nama)) { barisKotorTerbuang++; return; }
        const periode = normPeriode(r.periode);
        const key = nama + "|" + periode;
        if (!salesSummary[key]) salesSummary[key] = { nama: resolveAiNama(nama), periode, totalMemberSales: 0, totalHourlySales: 0 };
        salesSummary[key].totalMemberSales += parseFloat(r.total_sales) || 0;
      });
      rawSalesHourly.forEach(r => {
        const nama = normName(r.nama);
        if (!inDirektori(nama)) { barisKotorTerbuang++; return; }
        const periode = normPeriode(r.periode);
        const key = nama + "|" + periode;
        if (!salesSummary[key]) salesSummary[key] = { nama: resolveAiNama(nama), periode, totalMemberSales: 0, totalHourlySales: 0 };
        salesSummary[key].totalHourlySales += parseFloat(r.total_sales) || 0;
      });
      Object.values(salesSummary).forEach(g => {
        g.ratio = g.totalHourlySales > 0 ? Math.round((g.totalMemberSales / g.totalHourlySales) * 1000) / 10 : 0;
        g.selisih = Math.round((g.totalHourlySales - g.totalMemberSales) * 100) / 100;
      });

      // Total global sales
      let totalMemberAll = 0, totalHourlyAll = 0;
      rawSalesMember.forEach(r => { totalMemberAll += parseFloat(r.total_sales) || 0; });
      rawSalesHourly.forEach(r => { totalHourlyAll += parseFloat(r.total_sales) || 0; });
      const globalSalesRatio = totalHourlyAll > 0 ? Math.round((totalMemberAll / totalHourlyAll) * 1000) / 10 : 0;

      // KPI: Agregasi per karyawan (semua periode) — hanya nama direktori
      // Shortage per karyawan total
      const shortageByKaryawan = {};
      rawShortage.forEach(r => {
        const nama = normName(r.nama || r.nama_1 || "");
        if (!inDirektori(nama)) { barisKotorTerbuang++; return; }
        if (!shortageByKaryawan[nama]) shortageByKaryawan[nama] = { nama: resolveAiNama(nama), totalShort: 0, totalOver: 0, frekuensi: 0 };
        shortageByKaryawan[nama].frekuensi++;
        const pagi = parseInt(r.short_over_shift_pagi) || 0;
        const siang = parseInt(r.short_over_shift_siang) || 0;
        if (pagi < 0) shortageByKaryawan[nama].totalShort += Math.abs(pagi); if (pagi > 0) shortageByKaryawan[nama].totalOver += pagi;
        if (siang < 0) shortageByKaryawan[nama].totalShort += Math.abs(siang); if (siang > 0) shortageByKaryawan[nama].totalOver += siang;
      });
      const allShortageSorted = Object.values(shortageByKaryawan).sort((a,b) => b.totalShort - a.totalShort);
      const kpiShortageTertinggi = allShortageSorted.slice(0, 5);
      const kpiShortageTerendah = allShortageSorted.filter(s => s.totalShort === 0).sort((a,b) => a.frekuensi - b.frekuensi).slice(0, 5);

      // SP/BA per karyawan total (hanya nama direktori; output pakai ejaan resmi)
      const spByKaryawan = {};
      rawSpBa.forEach(r => { const n = normName(r.nama); if (!inDirektori(n)) { barisKotorTerbuang++; return; } spByKaryawan[n] = (spByKaryawan[n] || 0) + 1; });
      const allSpSorted = Object.entries(spByKaryawan).sort((a,b) => b[1] - a[1]);
      const kpiSpTertinggi = allSpSorted.slice(0, 5).map(([n,c]) => ({ nama: resolveAiNama(n), jumlah: c }));
      // Terendah = yang tidak punya SP sama sekali
      const allNamaSet = new Set(allKaryawan.map(k => normName(k.nama)));
      const namaNoSp = [...allNamaSet].filter(n => !spByKaryawan[n]);
      const kpiSpTerendah = namaNoSp.slice(0, 10).map(n => ({ nama: resolveAiNama(n), jumlah: 0 }));

      // Sakit per karyawan total (hanya nama direktori; output pakai ejaan resmi)
      const sakitByKaryawan = {};
      rawSakit.forEach(r => { const n = normName(r.nama); if (!inDirektori(n)) { barisKotorTerbuang++; return; } sakitByKaryawan[n] = (sakitByKaryawan[n] || 0) + 1; });
      const allSakitSorted = Object.entries(sakitByKaryawan).sort((a,b) => b[1] - a[1]);
      const kpiSakitTertinggi = allSakitSorted.slice(0, 5).map(([n,c]) => ({ nama: resolveAiNama(n), jumlah: c }));
      const namaNoSakit = [...allNamaSet].filter(n => !sakitByKaryawan[n]);
      const kpiSakitTerendah = namaNoSakit.slice(0, 10).map(n => ({ nama: resolveAiNama(n), jumlah: 0 }));

      // ===== FASE B: INTENT + EVIDENCE + MEMORI =====
      // Deteksi maksud pertanyaan agar hanya potongan data relevan yang dikirim (hemat token,
      // AI tetap bisa membaca sumber data yang sama dengan dashboard).
      const qLower = userMsg.toLowerCase();
      // Deteksi nama: cocokkan nama lengkap DAN nama depan/token terhadap direktori.
      // Kalau 1 nama cocok -> pakai. Kalau >1 berbagi token -> kirim candidates agar AI klarifikasi.
      const allNames = allKaryawan.map(k => normName(k.nama)).filter(Boolean);
      const fullHits = allNames.filter(n => n && qLower.includes(n.toLowerCase())).slice(0, 3);
      const tokens = qLower.split(/[^a-z]+/).filter(t => t.length >= 4);
      const partialHits = [];
      if (fullHits.length === 0 && tokens.length > 0) {
        for (const n of allNames) {
          const parts = n.toLowerCase().split(/\s+/);
          if (parts.some(p => p.length >= 4 && tokens.includes(p))) {
            partialHits.push(n);
            if (partialHits.length >= 5) break;
          }
        }
      }
      // searchNama aktif juga diperlakukan sebagai nama yang disebut
      const searchHit = searchNama ? allNames.filter(n => n.toLowerCase().includes(searchNama.toLowerCase())).slice(0, 3) : [];
      // Ekstrak periode YYYY-MM dari query (mis. "2026-09", "2026/09")
      const periodeMatch = userMsg.match(/20\d\d[-\/](0[1-9]|1[0-2])/);
      const periodeNorm = periodeMatch ? periodeMatch[0].replace("/", "-") : null;
      const panelFlags = {
        pos: /\bpos\b|kasir \d|transaksi/i.test(userMsg),
        pwp: /pwp/i.test(userMsg),
        member: /member/i.test(userMsg),
        ecobag: /ecobag|kantong/i.test(userMsg),
        sales: /sales(?!.*ecobag)|ratio|member.*hourly|%|persen/i.test(userMsg),
        shortage: /short|minus|over|selisih kas/i.test(userMsg),
        sp: /\bsp\b|surat|pelanggaran|berita acara/i.test(userMsg),
        sakit: /sakit|izin|absen/i.test(userMsg),
      };
      const panelsHit = Object.keys(panelFlags).filter(k => panelFlags[k]);
      const intent = {
        nama: fullHits,
        namaCandidates: fullHits.length > 0 ? [] : [...new Set([...partialHits, ...searchHit])].slice(0, 5),
        tren: /tren|grafik|naik|turun|banding|periode|bulan/i.test(userMsg),
        ranking: /tertinggi|terendah|terbaik|terburuk|ranking|siapa/i.test(userMsg),
        jual: /jual|penjualan|terjual/i.test(userMsg),
        bersih: /bersih|disiplin|\bnol\b|zero|tanpa (shortage|sakit|sp|pelanggaran)|tidak ada (shortage|sakit|sp|pelanggaran|minus)/i.test(userMsg),
        periode: periodeNorm,
        ...panelFlags,
        panelTunggal: panelsHit.length === 1 ? panelsHit[0] : null,
      };
      const atLeastOneTopic = intent.tren || intent.ranking || intent.bersih || intent.pos || intent.pwp || intent.member || intent.ecobag || intent.sales || intent.shortage || intent.sp || intent.sakit || intent.nama.length > 0 || intent.namaCandidates.length > 0;

      // PWP per karyawan per periode (hanya nama direktori, periode ternormalisasi)
      const pwpSummary = {};
      dedupePwpRows(rawPwp).forEach(r => {
        if (!r.nama) return;
        const nama = normName(r.nama);
        if (!inDirektori(nama)) { barisKotorTerbuang++; return; }
        const periode = normPeriode(r.periode);
        const key = nama + "|" + periode;
        if (!pwpSummary[key]) pwpSummary[key] = { nama: resolveAiNama(nama), periode, total: 0 };
        pwpSummary[key].total += parseInt(r.qty) || 0;
      });

      // Tren sales global per periode (Member vs Hourly + ratio)
      const salesTrend = {};
      Object.values(salesSummary).forEach(g => {
        if (!salesTrend[g.periode]) salesTrend[g.periode] = { periode: g.periode, totalMemberSales: 0, totalHourlySales: 0 };
        salesTrend[g.periode].totalMemberSales += g.totalMemberSales;
        salesTrend[g.periode].totalHourlySales += g.totalHourlySales;
      });
      Object.values(salesTrend).forEach(g => {
        g.ratio = g.totalHourlySales > 0 ? Math.round((g.totalMemberSales / g.totalHourlySales) * 1000) / 10 : 0;
        g.selisih = Math.round((g.totalHourlySales - g.totalMemberSales) * 100) / 100;
      });

      // Agregat POS per karyawan (dari sales hourly): POS mana dipakai + total transaksi
      // Hanya nama direktori + periode ternormalisasi agar bisa difilter periode.
      const posSummary = {};
      rawSalesHourly.forEach(r => {
        if (!r.nama) return;
        const nama = normName(r.nama);
        if (!inDirektori(nama)) { barisKotorTerbuang++; return; }
        const pos = r.pos || "-";
        const periode = normPeriode(r.periode);
        const key = nama + "|" + pos;
        if (!posSummary[key]) posSummary[key] = { nama: resolveAiNama(nama), pos, periode, count: 0, sales: 0 };
        posSummary[key].count += parseInt(r.count_transaksi) || 0;
        posSummary[key].sales += parseFloat(r.total_sales) || 0;
      });

      // Detail per karyawan yang disebut (semua periode, semua panel)
      // Summary menyimpan nama canonical; intent.nama norm -> bandingkan via normName.
      const namedDetails = {};
      intent.nama.forEach(n => {
        const match = (g) => normName(g.nama) === n;
        namedDetails[n] = {
          shortage: Object.values(shortageSummary).filter(match),
          member: Object.values(memberSummary).filter(match),
          ecobag: Object.values(ecobagSummary).filter(match),
          sales: Object.values(salesSummary).filter(match),
          pos: Object.values(posSummary).filter(match),
          pwp: Object.values(pwpSummary).filter(match),
        };
      });

      // Helper: batasi baris + info sisa agar token tidak bengkak
      const cap = (arr, n, sortFn) => {
        const sorted = sortFn ? [...arr].sort(sortFn) : arr;
        return { data: sorted.slice(0, n), total: sorted.length, ditampilkan: Math.min(n, sorted.length) };
      };

      // Detail SP per karyawan (nama+bulan+jenis) untuk pertanyaan pelanggaran
      const spDetailMap = {};
      rawSpBa.forEach(r => {
        if (!r.nama) return;
        const nama = normName(r.nama);
        if (!inDirektori(nama)) { barisKotorTerbuang++; return; }
        const bulan = normPeriode(r.bulan);
        const key = nama + "|" + bulan + "|" + ((r.jenis_pelanggaran || "Lainnya").trim() || "Lainnya");
        if (!spDetailMap[key]) spDetailMap[key] = { nama: resolveAiNama(nama), bulan, jenis: ((r.jenis_pelanggaran || "Lainnya").trim() || "Lainnya"), jumlah: 0 };
        spDetailMap[key].jumlah++;
      });

      // Detail sakit per karyawan per bulan
      const sakitDetailMap = {};
      rawSakit.forEach(r => {
        if (!r.nama) return;
        const nama = normName(r.nama);
        if (!inDirektori(nama)) { barisKotorTerbuang++; return; }
        const bulan = normPeriode(r.bulan);
        const key = nama + "|" + bulan;
        if (!sakitDetailMap[key]) sakitDetailMap[key] = { nama: resolveAiNama(nama), bulan, jumlah: 0 };
        sakitDetailMap[key].jumlah++;
      });

      // Agregat per karyawan untuk ranking top5/bottom5
      const memberByEmp = {}, ecobagByEmp = {}, salesByEmp = {}, pwpByEmp = {};
      Object.values(memberSummary).forEach(g => { memberByEmp[g.nama] = (memberByEmp[g.nama] || 0) + g.total; });
      Object.values(ecobagSummary).forEach(g => { ecobagByEmp[g.nama] = (ecobagByEmp[g.nama] || 0) + g.total; });
      Object.values(salesSummary).forEach(g => {
        if (!salesByEmp[g.nama]) salesByEmp[g.nama] = { nama: g.nama, totalMemberSales: 0, totalHourlySales: 0 };
        salesByEmp[g.nama].totalMemberSales += g.totalMemberSales;
        salesByEmp[g.nama].totalHourlySales += g.totalHourlySales;
      });
      Object.values(salesByEmp).forEach(g => { g.ratio = g.totalHourlySales > 0 ? Math.round((g.totalMemberSales / g.totalHourlySales) * 1000) / 10 : 0; });
      Object.values(pwpSummary).forEach(g => { pwpByEmp[g.nama] = (pwpByEmp[g.nama] || 0) + g.total; });

      const wantAll = !atLeastOneTopic;
      // Jika periode disebut (mis. 2026-09): saring evidence ke bulan itu saja.
      const P = intent.periode;
      const inPeriode = (g) => !P || (g.bulan || g.periode) === P;
      const periodeAda = (arr, getKey) => {
        if (!P) return null;
        const keys = new Set(arr.map(getKey));
        return keys.has(P) ? true : false;
      };
      const scoped = (obj) => P ? Object.fromEntries(Object.entries(obj).filter(([k]) => k.endsWith("|" + P))) : obj;
      const memberScoped = P ? Object.values(memberSummary).filter(g => g.bulan === P) : Object.values(memberSummary);
      const ecobagScoped = P ? Object.values(ecobagSummary).filter(g => g.bulan === P) : Object.values(ecobagSummary);
      const salesScoped = P ? Object.values(salesSummary).filter(g => g.periode === P) : Object.values(salesSummary);
      const pwpScoped = P ? Object.values(pwpSummary).filter(g => g.periode === P) : Object.values(pwpSummary);
      const shortageScoped = P ? Object.values(shortageSummary).filter(g => g.periode === P) : Object.values(shortageSummary);
      const sumBy = (arr, keyFn, valFn) => {
        const m = {};
        arr.forEach(g => { const k = keyFn(g); m[k] = (m[k] || 0) + valFn(g); });
        return m;
      };
      const memberScopedByEmp = sumBy(memberScoped, g => g.nama, g => g.total);
      const ecobagScopedByEmp = sumBy(ecobagScoped, g => g.nama, g => g.total);
      const pwpScopedByEmp = sumBy(pwpScoped, g => g.nama, g => g.total);
      const salesScopedByEmp = {};
      salesScoped.forEach(g => {
        if (!salesScopedByEmp[g.nama]) salesScopedByEmp[g.nama] = { nama: g.nama, totalMemberSales: 0, totalHourlySales: 0 };
        salesScopedByEmp[g.nama].totalMemberSales += g.totalMemberSales;
        salesScopedByEmp[g.nama].totalHourlySales += g.totalHourlySales;
      });
      Object.values(salesScopedByEmp).forEach(g => { g.ratio = g.totalHourlySales > 0 ? Math.round((g.totalMemberSales / g.totalHourlySales) * 1000) / 10 : 0; });
      // Jika tepat 1 panel terdeteksi: jangan sertakan evidence mentah panel lain (cegah salah ambil angka).
      const single = intent.panelTunggal;
      const want = (panel) => wantAll || intent[panel] || intent.nama.length > 0 || (single === panel);
      const hideOther = single && P;
      const evidence = {
        periodeDiminta: P,
        periodeKosong: P ? !(
          memberScoped.length || ecobagScoped.length || salesScoped.length || pwpScoped.length || shortageScoped.length
        ) : false,
        member: (!hideOther || single === "member") && want("member") ? cap(memberScoped, 30, (a, b) => b.total - a.total) : null,
        ecobag: (!hideOther || single === "ecobag") && want("ecobag") ? cap(ecobagScoped, 30, (a, b) => b.total - a.total) : null,
        sales: (!hideOther || single === "sales") && (wantAll || intent.sales || intent.tren || intent.ranking || intent.nama.length > 0) ? cap(salesScoped, 30, (a, b) => a.nama.localeCompare(b.nama)) : null,
        salesTrend: (!hideOther || single === "sales") && (wantAll || intent.sales || intent.tren) ? Object.values(salesTrend).sort((a, b) => a.periode.localeCompare(b.periode)) : null,
        pos: (!hideOther || single === "pos") && want("pos") ? cap(Object.values(posSummary).filter(g => !P || Object.values(salesSummary).some(s => s.nama === g.nama && s.periode === P)), 30, (a, b) => b.count - a.count) : null,
        pwp: (!hideOther || single === "pwp") && want("pwp") ? cap(pwpScoped, 30, (a, b) => b.total - a.total) : null,
        shortageDetail: (!hideOther || single === "shortage") && (wantAll || intent.shortage || intent.ranking || intent.nama.length > 0) ? cap(shortageScoped, 30, (a, b) => b.totalShort - a.totalShort) : null,
        spDetail: (!hideOther || single === "sp") && (wantAll || intent.sp || intent.ranking || intent.nama.length > 0) ? cap(Object.values(spDetailMap).filter(g => !P || g.bulan === P), 30, (a, b) => b.jumlah - a.jumlah) : null,
        sakitDetail: (!hideOther || single === "sakit") && (wantAll || intent.sakit || intent.ranking || intent.nama.length > 0) ? cap(Object.values(sakitDetailMap).filter(g => !P || g.bulan === P), 30, (a, b) => b.jumlah - a.jumlah) : null,
        rankingMember: (wantAll || intent.ranking || intent.member) ? {
          top5: Object.entries(P ? memberScopedByEmp : memberByEmp).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([nama, total]) => ({ nama, total, periode: P || "semua" })),
          bottom5: Object.entries(P ? memberScopedByEmp : memberByEmp).sort((a, b) => a[1] - b[1]).slice(0, 5).map(([nama, total]) => ({ nama, total, periode: P || "semua" })),
        } : null,
        rankingSales: (wantAll || intent.ranking || intent.sales) ? {
          top5: Object.values(P ? salesScopedByEmp : salesByEmp).sort((a, b) => b.ratio - a.ratio).slice(0, 5),
          bottom5: Object.values(P ? salesScopedByEmp : salesByEmp).sort((a, b) => a.ratio - b.ratio).slice(0, 5),
        } : null,
        rankingPwp: (wantAll || intent.ranking || intent.pwp) ? {
          top5: Object.entries(P ? pwpScopedByEmp : pwpByEmp).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([nama, total]) => ({ nama, total, periode: P || "semua" })),
          bottom5: Object.entries(P ? pwpScopedByEmp : pwpByEmp).sort((a, b) => a[1] - b[1]).slice(0, 5).map(([nama, total]) => ({ nama, total, periode: P || "semua" })),
        } : null,
        rankingEcobag: (wantAll || intent.ranking || intent.ecobag) ? {
          top5: Object.entries(P ? ecobagScopedByEmp : ecobagByEmp).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([nama, total]) => ({ nama, total, periode: P || "semua" })),
          bottom5: Object.entries(P ? ecobagScopedByEmp : ecobagByEmp).sort((a, b) => a[1] - b[1]).slice(0, 5).map(([nama, total]) => ({ nama, total, periode: P || "semua" })),
        } : null,
        namedDetails: intent.nama.length > 0 ? namedDetails : null,
        namaCandidates: intent.namaCandidates.length > 0 ? intent.namaCandidates : null,
      };

      // ===== FASE FINAL: DETERMINISTIC ENGINE =====
      // Ranking + tren + detail 1 nama dihitung pasti di JS (LLM dilarang hitung ulang).
      // LLM hanya mengubah jawabanPasti menjadi bahasa natural.
      const PANEL_LABEL = { ecobag: "Ecobag", member: "Member", sales: "Sales Ratio", pwp: "PWP", shortage: "Shortage", sp: "SP/BA", sakit: "Sakit/Izin", pos: "POS" };
      const PANEL_SATUAN = { ecobag: "pcs", member: "member", sales: "%", pwp: "pcs", shortage: "", sp: "kasus", sakit: "kali", pos: "transaksi" };
      const arahRendah = /terendah|terbaik|terbersih|terdisiplin|paling sedikit/i.test(userMsg);
      const rankRows = (entries, desc = true) => {
        const sorted = [...entries].sort((a, b) => desc ? b[1] - a[1] : a[1] - b[1]);
        return sorted.slice(0, 5).map(([nama, nilai], i) => ({ rank: i + 1, nama, nilai }));
      };
      let jawabanPasti = null;
      const panelScope = single || null;

      // --- Tipe 1: RANKING satu panel (mis. "ecobag tertinggi periode 2026-09") ---
      if (intent.ranking && panelScope && panelScope !== "pos") {
        const desc = !arahRendah;
        let entries = [], satuan = PANEL_SATUAN[panelScope] || "";
        if (panelScope === "ecobag") entries = Object.entries(P ? ecobagScopedByEmp : ecobagByEmp);
        else if (panelScope === "member") entries = Object.entries(P ? memberScopedByEmp : memberByEmp);
        else if (panelScope === "pwp") entries = Object.entries(P ? pwpScopedByEmp : pwpByEmp);
        else if (panelScope === "sales") entries = Object.values(P ? salesScopedByEmp : salesByEmp).map(g => [g.nama, g.ratio]);
        else if (panelScope === "shortage") entries = Object.entries(sumBy(shortageScoped, g => g.nama, g => Math.abs(g.totalShort || 0)));
        else if (panelScope === "sp") entries = Object.entries(sumBy(Object.values(spDetailMap).filter(g => !P || g.bulan === P), g => g.nama, g => g.jumlah));
        else if (panelScope === "sakit") entries = Object.entries(sumBy(Object.values(sakitDetailMap).filter(g => !P || g.bulan === P), g => g.nama, g => g.jumlah));
        const top5 = rankRows(entries, desc);
        if (top5.length === 0) {
          jawabanPasti = { tipe: "kosong", panel: panelScope, panelLabel: PANEL_LABEL[panelScope], periode: P || "semua", sumber: `Ranking ${PANEL_LABEL[panelScope]}` };
        } else {
          jawabanPasti = {
            tipe: "ranking", panel: panelScope, panelLabel: PANEL_LABEL[panelScope],
            periode: P || "semua", arah: desc ? "tertinggi" : "terendah",
            rank1: { ...top5[0], satuan }, top5: top5.map(r => ({ ...r, satuan })),
            sumber: `Ranking ${PANEL_LABEL[panelScope]}`,
          };
        }
      }

      // --- Tipe 2: TREN satu panel per periode ---
      if (!jawabanPasti && intent.tren && panelScope && (P || intent.nama.length === 0)) {
        const perSums = {};
        const pushPer = (key, val) => { perSums[key] = (perSums[key] || 0) + val; };
        if (panelScope === "ecobag") Object.values(ecobagSummary).forEach(g => pushPer(g.bulan, g.total));
        else if (panelScope === "member") Object.values(memberSummary).forEach(g => pushPer(g.bulan, g.total));
        else if (panelScope === "pwp") Object.values(pwpSummary).forEach(g => pushPer(g.periode, g.total));
        else if (panelScope === "sales") Object.values(salesTrend).forEach(g => pushPer(g.periode, g.totalMemberSales));
        else if (panelScope === "shortage") Object.values(shortageSummary).forEach(g => pushPer(g.periode, Math.abs(g.totalShort || 0)));
        const trenRows = Object.entries(perSums).sort((a, b) => a[0].localeCompare(b[0])).map(([periode, nilai]) => ({ periode, nilai, satuan: PANEL_SATUAN[panelScope] || "" }));
        if (trenRows.length > 0) {
          const vals = trenRows.map(r => r.nilai);
          const delta = vals.length > 1 ? vals[vals.length - 1] - vals[0] : 0;
          jawabanPasti = {
            tipe: "tren", panel: panelScope, panelLabel: PANEL_LABEL[panelScope],
            periode: P || "semua", trenRows,
            arahTren: delta > 0 ? "naik" : delta < 0 ? "turun" : "stabil", selisih: delta,
            sumber: panelScope === "sales" ? "Tren Sales" : `Ranking ${PANEL_LABEL[panelScope]}`,
          };
        }
      }

      // --- Tipe BERSIH: kasir kategori paling rendah (short 0 + sakit 0 + SP 0, min 2 dari 3) ---
      // Hanya status Kontrak/PPKK/Maganghub. Over kecil tidak menggugurkan, hanya ditampilkan.
      if (!jawabanPasti && intent.bersih) {
        const ALLOWED_BERSIH = new Set(["KONTRAK", "PPKK", "MAGANGHUB"]);
        const periodeBersih = P || filterBulan || null;
        const sumNama = {};
        const addShort = (nama, short, over) => {
          if (!sumNama[nama]) sumNama[nama] = { nama, short: 0, over: 0, sakit: 0, sp: 0 };
          sumNama[nama].short += Math.abs(short || 0);
          sumNama[nama].over += over || 0;
        };
        const addCount = (nama, field, val) => {
          if (!sumNama[nama]) sumNama[nama] = { nama, short: 0, over: 0, sakit: 0, sp: 0 };
          sumNama[nama][field] += val || 0;
        };
        Object.values(shortageSummary).forEach(g => { if (periodeBersih && g.periode !== periodeBersih) return; addShort(g.nama, g.totalShort, g.totalOver); });
        Object.values(sakitDetailMap).forEach(g => { if (periodeBersih && g.bulan !== periodeBersih) return; addCount(g.nama, "sakit", g.jumlah); });
        Object.values(spDetailMap).forEach(g => { if (periodeBersih && g.bulan !== periodeBersih) return; addCount(g.nama, "sp", g.jumlah); });
        const daftar = [];
        Object.keys(namaCanonical).forEach(normKey => {
          if (!ALLOWED_BERSIH.has(statusDirektori[normKey] || "")) return;
          const nama = namaCanonical[normKey];
          const v = sumNama[nama] || { nama, short: 0, over: 0, sakit: 0, sp: 0 };
          const kriteria = [];
          if (v.short === 0) kriteria.push("shortage 0");
          if (v.sakit === 0) kriteria.push("sakit 0");
          if (v.sp === 0) kriteria.push("SP 0");
          if (kriteria.length >= 2) daftar.push({ nama, status: statusDirektori[normKey], short: v.short, over: v.over, sakit: v.sakit, sp: v.sp, kriteria, skor: kriteria.length });
        });
        daftar.sort((a, b) => b.skor - a.skor || a.short - b.short || a.nama.localeCompare(b.nama));
        jawabanPasti = {
          tipe: "bersih", panel: "bersih", panelLabel: "Karyawan Bersih",
          periode: periodeBersih || "semua",
          totalEligible: Object.keys(namaCanonical).filter(n => ALLOWED_BERSIH.has(statusDirektori[n] || "")).length,
          totalLolos: daftar.length,
          daftar: daftar.slice(0, 50).map((d, i) => ({ rank: i + 1, ...d })),
          sumber: "Karyawan Bersih",
        };
      }

      // --- Tipe 3: DETAIL 1 nama karyawan yang disebut ---
      if (!jawabanPasti && intent.nama.length === 1) {
        const n = intent.nama[0];
        const det = namedDetails[n];
        if (det) {
          const tot = (arr, fn) => arr.reduce((s, g) => s + (fn(g) || 0), 0);
          jawabanPasti = {
            tipe: "detail_nama", panel: "semua", panelLabel: "Semua Panel",
            nama: n, periode: P || "semua",
            ringkas: {
              member: tot(det.member.filter(g => !P || g.bulan === P), g => g.total),
              ecobag: tot(det.ecobag.filter(g => !P || g.bulan === P), g => g.total),
              salesRatioTerakhir: (() => {
                const s = det.sales.filter(g => !P || g.periode === P).sort((a, b) => (b.periode || "").localeCompare(a.periode || ""))[0];
                return s ? { periode: s.periode, ratio: s.ratio, memberSales: s.totalMemberSales, hourlySales: s.totalHourlySales } : null;
              })(),
              shortageAbs: tot(det.shortage.filter(g => !P || g.periode === P), g => Math.abs(g.totalShort || 0)),
              pwp: tot(det.pwp.filter(g => !P || g.periode === P), g => g.total),
            },
            sumber: "Detail Karyawan",
          };
        }
      }

      // Memori: 4 pesan terakhir agar follow-up ("dia?", "bulan lalu?") tidak ngawur
      const history = aiChat.slice(-4).map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', text: String(m.text || '').slice(0, 500) }));

      const activePanelData = {
        activePanel,
        jawabanPasti,
        barisKotorTerbuang,
        empMenu: selectedKaryawan ? empMenu : null,
        selectedKaryawan: selectedKaryawan ? { nama: selectedKaryawan.nama, stats: empStats } : null,
        filterAktif: { searchNama: searchNama || null, filterBulan: filterBulan || null, filterTipe: filterTipe || null, dirUnder: dirUnder || null, dirStatus: dirStatus || null },
        totalKaryawan: allKaryawan.length,
        intent,
        kpi: {
          shortage: { tertinggi: kpiShortageTertinggi, terendah: kpiShortageTerendah },
          sp: { tertinggi: kpiSpTertinggi, terendah: kpiSpTerendah },
          sakit: { tertinggi: kpiSakitTertinggi, terendah: kpiSakitTerendah },
        },
        globalSales: { totalMember: totalMemberAll, totalHourly: totalHourlyAll, ratio: globalSalesRatio },
        memberSummary: evidence.member ? evidence.member.data : [],
        ecobagSummary: evidence.ecobag ? evidence.ecobag.data : [],
        salesSummary: evidence.sales ? evidence.sales.data : [],
        evidence,
      };

      // Fase D: tanpa jawabanPasti -> backend masuk mode agen (query DB via tools).
      setAiAgentMode(!activePanelData.jawabanPasti);
      const res = await fetch('/api/supervisor/ai-agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: userMsg, context: activePanelData, history })
      });
      const json = await res.json();
      if (json.success) {
        setAiChat(prev => [...prev, { role: 'assistant', text: json.reply }]);
      } else {
        setAiChat(prev => [...prev, { role: 'assistant', text: "Maaf, AI sedang mengalami kendala: " + json.message }]);
      }
    } catch (err) {
      setAiChat(prev => [...prev, { role: 'assistant', text: "Error koneksi ke AI: " + err.message }]);
    }
    setAiLoading(false);
    setAiAgentMode(false);
  };

  const exportToExcel = (dataToExport, fileName, sheetName = "Data") => {
    if (!dataToExport || dataToExport.length === 0) {
      alert("Tidak ada data untuk diexport!");
      return;
    }
    const worksheet = XLSX.utils.json_to_sheet(dataToExport);
    
    // Auto fit column widths
    const colWidths = [];
    dataToExport.forEach(row => {
      Object.keys(row).forEach((key, i) => {
        const val = row[key] ? String(row[key]) : "";
        colWidths[i] = Math.max(colWidths[i] || 10, key.length, val.length);
      });
    });
    worksheet["!cols"] = colWidths.map(w => ({ wch: Math.min(w + 3, 50) }));

    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
    XLSX.writeFile(workbook, `${fileName}_${new Date().toISOString().split('T')[0]}.xlsx`);
  };

  const exportAllPanels = () => {
    const wb = XLSX.utils.book_new();

    if (allKaryawan.length > 0) {
      const wsDir = XLSX.utils.json_to_sheet(allKaryawan);
      XLSX.utils.book_append_sheet(wb, wsDir, "Direktori Staff");
    }
    if (rawShortage.length > 0) {
      const wsShort = XLSX.utils.json_to_sheet(rawShortage);
      XLSX.utils.book_append_sheet(wb, wsShort, "Shortage");
    }
    if (rawEcobag.length > 0) {
      const wsEco = XLSX.utils.json_to_sheet(rawEcobag);
      XLSX.utils.book_append_sheet(wb, wsEco, "Ecobag");
    }
    if (rawMember.length > 0) {
      const wsMem = XLSX.utils.json_to_sheet(rawMember);
      XLSX.utils.book_append_sheet(wb, wsMem, "Member");
    }
    if (rawSakit.length > 0) {
      const wsSak = XLSX.utils.json_to_sheet(rawSakit);
      XLSX.utils.book_append_sheet(wb, wsSak, "Sakit-Izin");
    }
    if (rawSpBa.length > 0) {
      const wsSp = XLSX.utils.json_to_sheet(rawSpBa);
      XLSX.utils.book_append_sheet(wb, wsSp, "SP-BA");
    }
    if (rawSalesMember.length > 0 || rawSalesHourly.length > 0) {
      const wsSm = XLSX.utils.json_to_sheet(rawSalesMember);
      XLSX.utils.book_append_sheet(wb, wsSm, "Sales Member");
      const wsSh = XLSX.utils.json_to_sheet(rawSalesHourly);
      XLSX.utils.book_append_sheet(wb, wsSh, "Sales Hourly");
    }
    if (rawPwp.length > 0) {
      const wsPwp = XLSX.utils.json_to_sheet(dedupePwpRows(rawPwp));
      XLSX.utils.book_append_sheet(wb, wsPwp, "PWP");
    }

    XLSX.writeFile(wb, `Semua_Data_Supervisor_${new Date().toISOString().split('T')[0]}.xlsx`);
  };

  useEffect(() => {
    if (isSupervisorLoggedIn) fetchGlobalData();
  }, [isSupervisorLoggedIn]);

  useEffect(() => {
    if (selectedKaryawan) {
      renderIndividualChart();
    }
  }, [selectedKaryawan, empMenu]);

  useEffect(() => {
    if (activeModalData?.type === 'global_sales_chart') {
      renderSalesChart(salesChartPeriods);
    }
  }, [activeModalData, salesChartPeriods, empHistory.sales, salesChartData]);

  // Reset sort setiap kali pindah panel, supaya sort dari panel lain tidak terbawa
  useEffect(() => {
    setSortConfig({ key: null, direction: "desc" });
  }, [activePanel]);

  // LOGIKA: TARIK SEMUA DATA TANPA BATAS 1000 BARIS — OPTIMIZED.
  // 1) Request pertama sekaligus membawa jumlah total baris (count exact) + halaman pertama.
  // 2) Tabel <= 1000 baris: selesai dalam 1 request.
  // 3) Tabel besar: semua halaman DITARIK PARALEL (batch 8 request) dengan urutan stabil
  //    (kolom `id` / `created_at`) supaya tidak ada baris dobel/hilang antar halaman.
  // 4) Tanpa kolom sort yang bisa diandalkan: fallback ke loop sekuensial cara lama.
  const fetchAllData = async (table, orderByCol = null) => {
    const step = 1000;

    const fetchPageSequential = async () => {
      let all = [];
      let from = 0;
      while (true) {
        let sq = supabase.from(table).select("*").range(from, from + step - 1);
        if (orderByCol) sq = sq.order(orderByCol, { ascending: true });
        const { data, error } = await sq;
        if (error) { console.error(`Error fetch ${table}:`, error); break; }
        if (data && data.length > 0) {
          all = [...all, ...data];
          if (data.length < step) break;
          from += step;
        } else {
          break;
        }
      }
      return all;
    };

    let q = supabase.from(table).select("*", { count: "exact" }).range(0, step - 1);
    if (orderByCol) q = q.order(orderByCol, { ascending: true });
    const { data, error, count } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);

    // Tabel kecil (<= 1000 baris): selesai dalam 1 request.
    if (count != null && count <= step && count > 0) return data || [];
    if (count === 0) return [];

    // Kolom sort stabil untuk pagination paralel (id = primary key unik,
    // created_at alternatif); tanpa ini pagination paralel bisa dobel/hilang.
    const row0 = (data && data[0]) || {};
    const sortCol = orderByCol || (row0.id != null ? "id" : row0.created_at != null ? "created_at" : null);
    if (count == null || !sortCol) return fetchPageSequential();

    // Tabel besar: tarik semua halaman paralel (batch 8 request sekaligus).
    const pages = Math.ceil(count / step);
    const reqs = [];
    for (let p = 0; p < pages; p++) {
      reqs.push(
        supabase.from(table).select("*")
          .range(p * step, p * step + step - 1)
          .order(sortCol, { ascending: true })
      );
    }
    const rows = [];
    for (let i = 0; i < reqs.length; i += 8) {
      const parts = await Promise.all(reqs.slice(i, i + 8));
      for (const part of parts) {
        if (part.error) throw new Error(`${table}: ${part.error.message}`);
        rows.push(...(part.data || []));
      }
    }
    return rows;
  };

  useEffect(() => {
    const savedSup = localStorage.getItem("ccm_sup");
    if (savedSup) {
      try {
        const parsedUser = JSON.parse(savedSup);
        if (isSupervisorWhitelisted(parsedUser?.nama)) {
          setSupervisorUser(parsedUser);
          setIsSupervisorLoggedIn(true);
        } else {
          localStorage.removeItem("ccm_sup");
          window.location.replace("/");
        }
      } catch (e) {
        localStorage.removeItem("ccm_sup");
        window.location.replace("/");
      }
    } else {
      window.location.replace("/");
    }
  }, []);

  async function prosesLoginSupervisor(e) {
    e.preventDefault();
    setSupLoginError("");
    if (!supNik || !supPassword) {
      setSupLoginError("Wajib isi NIK & ID Swipe!");
      return;
    }
    setSupLoginLoading(true);
    try {
      const { data: userData, error } = await supabase
        .from("nik").select("*").eq("nik", supNik).eq("id_swipe", supPassword).single();
 
      if (error || !userData) {
        setSupLoginError("NIK atau ID Swipe salah!");
        setSupLoginLoading(false);
        return;
      }
 
      if (!isSupervisorWhitelisted(userData.nama)) {
        setSupLoginError("Akses ditolak. Panel ini khusus untuk Supervisor/TRC terdaftar.");
        setSupLoginLoading(false);
        return;
      }
 
      // Simpan di ccm_sup DAN ccm_user untuk sharing akses
      localStorage.setItem("ccm_sup", JSON.stringify(userData));
      localStorage.setItem("ccm_user", JSON.stringify(userData));
      setSupervisorUser(userData);
      setIsSupervisorLoggedIn(true);
      setSupLoginLoading(false);
    } catch (err) {
      setSupLoginError("Error koneksi: " + err.message);
      setSupLoginLoading(false);
    }
  }
 
  function prosesLogoutSupervisor() {
    if (confirm("Yakin ingin keluar dari Panel Supervisor?")) {
      localStorage.removeItem("ccm_sup");
      setIsSupervisorLoggedIn(false);
      setSupervisorUser(null);
      setSupNik("");
      setSupPassword("");
      setSelectedKaryawan(null);
      setActivePanel("dir");
    }
  }
  
  async function handleSyncKasir() {
    setSyncStatus({ loading: true, message: "Menyinkronkan data dari Google Sheets ke Supabase...", success: null });
    try {
      const res = await fetch('/api/sync');
      const json = await res.json();
      setSyncStatus({ loading: false, message: json.message || (json.success ? "Sinkronisasi sukses!" : "Gagal sync"), success: json.success });
    } catch (err) {
      setSyncStatus({ loading: false, message: "Error koneksi: " + err.message, success: false });
    }
  }

  async function handleSyncTable(tableName) {
    setSyncStatus({ loading: true, message: `Menyinkronkan ${tableName} dari Google Sheets...`, success: null });
    try {
      const res = await fetch(`/api/sync/${tableName}`);
      const json = await res.json();
      setSyncStatus({ loading: false, message: json.message || (json.success ? "Sinkronisasi sukses!" : "Gagal sync"), success: json.success });
      if (json.success) {
        // Single sync: cukup muat ulang tabel itu saja, tidak perlu 9 tabel.
        fetchGlobalData(tableName);
      }
    } catch (err) {
      setSyncStatus({ loading: false, message: "Error koneksi: " + err.message, success: false });
    }
  }

  const fetchGlobalData = async (onlyTable = null) => {
    // Setter per tabel (dipakai semua jalur: cache instan, refresh belakang, staged load)
    const tableSetters = [
      ["nik", setAllKaryawan],
      ["member_per_day", setRawMember],
      ["sales_member", setRawSalesMember],
      ["sales_hourly", setRawSalesHourly],
      ["shortage_per_day", setRawShortage],
      ["ecobag_per_day", setRawEcobag],
      ["sakit_per_day", setRawSakit],
      ["sp_ba_per_day", setRawSpBa],
      ["pwp_kasir", setRawPwp],
    ];
    const setterMap = Object.fromEntries(tableSetters);
    // Simpan snapshot ke cache IndexedDB (fire-and-forget, gagal diabaikan)
    const persistCache = (table, rows) => saveCachedTable(table, rows).catch(() => {});

    // SINGLE: muat ulang 1 tabel saja (tanpa spinner full, tanpa sentuh tahap lain).
    if (onlyTable) {
      setLoadStage(`Memuat ulang tabel ${onlyTable}…`);
      setLoadErrors(prev => {
        const next = { ...prev };
        delete next[onlyTable];
        return next;
      });
      try {
        const data = await fetchAllData(onlyTable, onlyTable === "nik" ? "nama" : null);
        if (setterMap[onlyTable]) setterMap[onlyTable](data || []);
        persistCache(onlyTable, data);
        setLoadedTables(prev => [...new Set([...prev, onlyTable])]);
        setLoadStage(`Tabel ${onlyTable} termuat.`);
      } catch (err) {
        console.error(`Error fetch ${onlyTable}:`, err);
        setLoadErrors(prev => ({ ...prev, [onlyTable]: String(err?.message || err) }));
        setLoadStage(`Gagal memuat ${onlyTable} — coba lagi.`);
      }
      return;
    }

    // FULL: cek cache dulu (stale-while-revalidate).
    setLoading(true);
    setLoadedTables([]);
    setLoadErrors({});
    let cancelled = false;
    const markLoaded = (names) => {
      if (cancelled) return;
      setLoadedTables(prev => [...new Set([...prev, ...names])]);
    };
    const markError = (name, err) => {
      if (cancelled) return;
      console.error(`Error fetch ${name}:`, err);
      setLoadErrors(prev => ({ ...prev, [name]: String(err?.message || err) }));
    };
    const safeFetch = async (table, orderByCol = null) => {
      try {
        const data = await fetchAllData(table, orderByCol);
        return data || [];
      } catch (err) {
        markError(table, err);
        return [];
      }
    };
    const TOTAL_TABLES = tableSetters.length;

    try {
      // ===== CEK CACHE (IndexedDB) =====
      // Cache lengkap (9/9) dan belum usang (< 24 jam): render instan dari cache,
      // lalu tarik ulang semua tabel dari Supabase DI BELAKANG (tanpa spinner).
      const cached = await loadAllCached(tableSetters.map(([t]) => t));
      if (cancelled) return;
      if (cached.loaded.length === TOTAL_TABLES && isFresh(cached.savedAt)) {
        for (const [tbl] of tableSetters) {
          setterMap[tbl](cached.tables[tbl] || []);
        }
        setLoadedTables(tableSetters.map(([t]) => t));
        setLoading(false);
        setCacheInfo({ saved: cached.savedAt, refreshing: true });

        // TARIK ULANG DI BELAKANG: semua tabel paralel, begitu selesai
        // ganti data di layar dengan yang terbaru + simpan snapshot cache baru.
        let bgDone = 0;
        Promise.all(tableSetters.map(async ([tbl, setter]) => {
          try {
            const data = await fetchAllData(tbl, tbl === "nik" ? "nama" : null);
            if (cancelled) return;
            setter(data || []);
            persistCache(tbl, data || []);
          } catch (err) {
            // Gagal refresh di belakang: diamkan — data cache di layar tetap dipakai.
            console.error(`Error background refresh ${tbl}:`, err);
          }
          bgDone += 1;
        })).then(() => {
          if (cancelled) return;
          setCacheInfo({ saved: Date.now(), refreshing: false });
          // Banner informasi cache hilang sendiri setelah beberapa detik.
          setTimeout(() => { setCacheInfo(null); }, 5000);
        });
        return;
      }

      // ===== STAGED LOAD (cache kosong / usang) =====
      // TAHAP 1: Direktori dulu — halaman langsung bisa dipakai.
      setLoadStage("Tahap 1/2: Direktori karyawan…");
      const nikData = await safeFetch("nik", "nama");
      if (cancelled) return;
      setAllKaryawan(nikData || []);
      if (nikData && nikData.length) persistCache("nik", nikData);
      markLoaded(["nik"]);
      setLoading(false);

      // TAHAP 2: SEMUA tabel data DITARIK PARALEL sekaligus (tidak antre satu per satu),
      // masing-masing menandai tabelnya sendiri saat selesai (progress tetap terlihat).
      setLoadStage("Tahap 2/2: Memuat semua tabel data…");
      let doneCount = 1; // nik sudah termuat di Tahap 1
      await Promise.all((tableSetters.filter(([t]) => t !== "nik")).map(async ([tbl, setter]) => {
        const data = await safeFetch(tbl);
        if (cancelled) return;
        setter(data || []);
        if (data && data.length) persistCache(tbl, data);
        doneCount += 1;
        markLoaded([tbl]);
      }));
      if (cancelled) return;

      if (doneCount >= TOTAL_TABLES) {
        setLoadStage(`Semua data termuat (${TOTAL_TABLES}/${TOTAL_TABLES}).`);
      } else {
        setLoadStage(`Sebagian data gagal dimuat (${doneCount}/${TOTAL_TABLES}) — coba lagi per tabel.`);
      }
    } catch (err) {
      console.error(err);
      setLoading(false);
      setLoadStage("Sebagian data gagal dimuat — coba lagi per tabel.");
    }
  };

  const normalizeTgl = (val, order = 'DMY') => {
  if (!val) return null;
  let s = String(val).trim();
  s = s.split('T')[0].split(' ')[0];
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const slash = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (slash) { const [, a, b, y] = slash; const [d, m] = order === 'MDY' ? [b, a] : [a, b]; return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`; }
  const dash = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (dash) { const [, a, b, y] = dash; const [d, m] = order === 'MDY' ? [b, a] : [a, b]; return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`; }
  return s;
};

  const handleKaryawanClick = (karyawan) => {
    setSelectedKaryawan(karyawan);
    setActivePanel("emp_detail");
    setEmpMenu("shortage");

    const nama = karyawan.nama;
    const namaKey = normName(nama);
    const mData = rawMember.filter(r => normName(r.nama) === namaKey);
    let tMem = 0; let mGroups = {};
    mData.forEach(r => {
      tMem += parseInt(r.qty) || 0;
      if (!mGroups[r.bulan]) mGroups[r.bulan] = { bulan: r.bulan, totalPerBulan: 0, details: [] };
      mGroups[r.bulan].totalPerBulan += parseInt(r.qty) || 0;
      mGroups[r.bulan].details.push({ tgl: r.tanggal, qty: r.qty });
    });

    const sPagi = rawShortage.filter(r => normName(r.nama) === namaKey);
    const sSiang = rawShortage.filter(r => normName(r.nama_1) === namaKey);
    let tShort = 0; let sGroups = {};
    const processS = (arr, isPagi) => {
      arr.forEach(r => {
        tShort++;
        const nominal = parseInt(isPagi ? r.short_over_shift_pagi : r.short_over_shift_siang) || 0;
        if (!sGroups[r.periode]) sGroups[r.periode] = { bulan: r.periode, frekuensi: 0, totalShort: 0, totalOver: 0, details: [] };
        sGroups[r.periode].frekuensi++;
        if (nominal < 0) sGroups[r.periode].totalShort += nominal;
        if (nominal > 0) sGroups[r.periode].totalOver += nominal;
        sGroups[r.periode].details.push({ tgl: r.tanggal, pos: r.pos, shift: isPagi?'PAGI':'SIANG', nominal });
      });
    };
    processS(sPagi, true); processS(sSiang, false);

    const eData = rawEcobag.filter(r => normName(r.staff_name) === namaKey);
    let tEco = 0; let eList = [];
    eData.forEach(r => {
      tEco += parseInt(r.total) || 0;
      eList.push({ bulan: r.year_month || r.month, la: r.bag_la, me: r.bag_me, sm: r.bag_sm, totalPerBulan: r.total });
    });

    const sakData = rawSakit.filter(r => normName(r.nama) === namaKey);
    let tSak = sakData.length; let sakGroups = {};
    sakData.forEach(r => {
      if (!sakGroups[r.bulan]) sakGroups[r.bulan] = { bulan: r.bulan, totalPerBulan: 0, details: [] };
      sakGroups[r.bulan].totalPerBulan++;
      sakGroups[r.bulan].details.push({ tglTidakMasuk: r.tgl_tidak_masuk, tglMulaiMasuk: r.tgl_mulai_masuk, keterangan: r.keterangan, diagnosa: r.reason_diagnosa, klinik: r.alamat_klinik });
    });

    const spData = rawSpBa.filter(r => normName(r.nama) === namaKey);
    let tSp = spData.length; let spGroups = {};
    spData.forEach(r => {
      if (!spGroups[r.bulan]) spGroups[r.bulan] = { bulan: r.bulan, totalPerBulan: 0, details: [] };
      spGroups[r.bulan].totalPerBulan++;
      spGroups[r.bulan].details.push({ tanggal: r.tanggal, jenis: r.jenis_pelanggaran, remarks: r.remarks, surat: r.surat_pernyataan, under: r.pic_under });
    });

    const smDataEmp = rawSalesMember.filter(r => normName(r.nama) === namaKey);
    const shDataEmpRaw = rawSalesHourly.filter(r => normName(r.nama) === namaKey && (!filterBulan || r.periode === filterBulan));
    
    // Dedupe sales_hourly
    const seenShKeys = new Set();
    const shDataEmp = shDataEmpRaw.filter(r => {
      const key = [r.tanggal, r.nama, r.id_swipe, r.total_sales, r.count_transaksi, r.periode].join('|');
      if (seenShKeys.has(key)) return false;
      seenShKeys.add(key);
      return true;
    });

let memberMapEmp = {};
smDataEmp.forEach(r => {
  const tgl = normalizeTgl(r.tanggal, 'DMY'); if (!tgl) return;
  const pos = r.pos || '-';
  const key = tgl + '|' + pos; // per tanggal+POS (sama seperti panel Sales Ratio) supaya keterangan POS tampil di detail
  if (!memberMapEmp[key]) memberMapEmp[key] = { sales: 0, periode: r.periode || '' };
  memberMapEmp[key].sales += parseFloat(r.total_sales) || 0;
});
let hourlyMapEmp = {};
shDataEmp.forEach(r => {
  const tgl = normalizeTgl(r.tanggal, 'DMY'); if (!tgl) return;
  const pos = r.pos || '-';
  const key = tgl + '|' + pos;
  if (!hourlyMapEmp[key]) hourlyMapEmp[key] = { sales: 0, count: 0, periode: r.periode || '' };
  hourlyMapEmp[key].sales += parseFloat(r.total_sales) || 0;
  hourlyMapEmp[key].count += parseInt(r.count_transaksi) || 0;
});
const allTglEmp = new Set([...Object.keys(memberMapEmp), ...Object.keys(hourlyMapEmp)]);
let salesGroupsEmp = {};
allTglEmp.forEach(key => {
  const parts = key.split('|');
  const tgl = parts[0];
  const pos = parts[1] || '-';
  const m = memberMapEmp[key] || { sales: 0, periode: '' };
  const h = hourlyMapEmp[key] || { sales: 0, count: 0, periode: '' };
  const periode = m.periode || h.periode || 'Unknown';
  if (!salesGroupsEmp[periode]) salesGroupsEmp[periode] = { bulan: periode, totalMemberSales: 0, totalHourlySales: 0, totalCount: 0, details: [] };
  salesGroupsEmp[periode].totalMemberSales += m.sales;
  salesGroupsEmp[periode].totalHourlySales += h.sales;
  salesGroupsEmp[periode].totalCount += h.count;
  salesGroupsEmp[periode].details.push({ tgl, pos, memberSales: m.sales, hourlySales: h.sales, count: h.count, avgTransaction: h.count > 0 ? Math.round(h.sales / h.count) : 0 });
});
const finalSalesGroupsEmp = Object.values(salesGroupsEmp).map(g => {
  g.details.sort((a, b) => (b.tgl || '').localeCompare(a.tgl || ''));
  g.selisih = Math.round((g.totalHourlySales - g.totalMemberSales) * 100) / 100;
  g.ratio = g.totalHourlySales > 0 ? Math.round((g.totalMemberSales / g.totalHourlySales) * 1000) / 10 : 0;
  g.avgTransaction = g.totalCount > 0 ? Math.round(g.totalHourlySales / g.totalCount) : 0;
  return g;
}).sort((a, b) => b.bulan.localeCompare(a.bulan));
let totalMemberSalesEmp = 0, totalHourlySalesEmp = 0;
Object.values(salesGroupsEmp).forEach(g => { totalMemberSalesEmp += g.totalMemberSales; totalHourlySalesEmp += g.totalHourlySales; });
const overallSalesRatioEmp = totalHourlySalesEmp > 0 ? Math.round((totalMemberSalesEmp / totalHourlySalesEmp) * 1000) / 10 : null;

    const pwpDataEmp = dedupePwpRows(rawPwp.filter(r => normName(r.nama) === namaKey));
    let pwpGroupsEmp = {};
    pwpDataEmp.forEach(r => {
      const periode = r.periode || 'Unknown';
      const qty = parseInt(r.qty) || 0;
      if (!pwpGroupsEmp[periode]) pwpGroupsEmp[periode] = { bulan: periode, totalPerBulan: 0, details: [] };
      pwpGroupsEmp[periode].totalPerBulan += qty;
      pwpGroupsEmp[periode].details.push({ tanggal: r.tanggal, sku: r.sku_produk, produk: r.nama_barang, qty });
    });
    const finalPwpGroupsEmp = Object.values(pwpGroupsEmp).sort((a, b) => b.bulan.localeCompare(a.bulan));
    const totalPwpEmp = pwpDataEmp.reduce((s, r) => s + (parseInt(r.qty) || 0), 0);
    
    setEmpStats({ member: tMem, ecobag: tEco, shortage: tShort, sp: tSp, sakit: tSak, salesRatio: overallSalesRatioEmp, pwp: totalPwpEmp });
    setEmpHistory({
  member: Object.values(mGroups).sort((a,b)=>b.bulan.localeCompare(a.bulan)),
  shortage: Object.values(sGroups).sort((a,b)=>b.bulan.localeCompare(a.bulan)),
  ecobag: eList.sort((a,b)=>b.bulan.localeCompare(a.bulan)),
  sakit: Object.values(sakGroups).sort((a,b)=>b.bulan.localeCompare(a.bulan)),
  sp: Object.values(spGroups).sort((a,b)=>b.bulan.localeCompare(a.bulan)),
  sales: finalSalesGroupsEmp,
  pwp: finalPwpGroupsEmp
});
  };

  const renderIndividualChart = () => {
    const canvas = document.getElementById("individualChartCanvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const existingChart = Chart.getChart("individualChartCanvas");
    if (existingChart) existingChart.destroy();

    if (empMenu === "shortage") {
      const labels = empHistory.shortage.map(h => h.bulan).reverse();
      const shorts = empHistory.shortage.map(h => Math.abs(h.totalShort)).reverse();
      const overs = empHistory.shortage.map(h => h.totalOver).reverse();
      new Chart(ctx, { type: "line", data: { labels, datasets: [ { label: "Short", data: shorts, borderColor: "#e74c3c", tension: 0.3, fill: true, backgroundColor: "rgba(231,76,60,0.05)" }, { label: "Over", data: overs, borderColor: "#3498db", tension: 0.3, fill: true, backgroundColor: "rgba(52,152,219,0.05)" } ] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, position: "top", labels: { usePointStyle: true, boxWidth: 8 } } } } });
    } else if (empMenu === "member") {
      const labels = empHistory.member.map(h => h.bulan).reverse();
      const totals = empHistory.member.map(h => h.totalPerBulan).reverse();
      new Chart(ctx, { type: "bar", data: { labels, datasets: [{ label: "Total Member", data: totals, backgroundColor: "#C80082", borderRadius: 6 }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, position: "top", labels: { usePointStyle: true, boxWidth: 8 } } } } });
    } else if (empMenu === "ecobag") {
      const labels = empHistory.ecobag.map(h => h.bulan).reverse();
      const la = empHistory.ecobag.map(h => h.la || 0).reverse();
      const me = empHistory.ecobag.map(h => h.me || 0).reverse();
      const sm = empHistory.ecobag.map(h => h.sm || 0).reverse();
      new Chart(ctx, { type: "bar", data: { labels, datasets: [{ label: "Large", data: la, backgroundColor: "#e74c3c", borderRadius: 6 }, { label: "Medium", data: me, backgroundColor: "#f39c12", borderRadius: 6 }, { label: "Small", data: sm, backgroundColor: "#3498db", borderRadius: 6 }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, position: "top", labels: { usePointStyle: true, boxWidth: 8 } } } } });
    } else if (empMenu === "sp") {
      const labels = empHistory.sp.map(h => h.bulan).reverse();
      const kinds = [...new Set(empHistory.sp.flatMap(h => (h.details || []).map(d => ((d.jenis || 'Lainnya').trim() || 'Lainnya'))))].sort();
      const datasets = kinds.map((k, i) => ({ label: k, data: empHistory.sp.map(h => (h.details || []).filter(d => ((d.jenis || 'Lainnya').trim() || 'Lainnya') === k).length).reverse(), backgroundColor: CHART_COLORS[i % CHART_COLORS.length], borderRadius: 6 }));
      new Chart(ctx, { type: "bar", data: { labels, datasets }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, position: "top", labels: { usePointStyle: true, boxWidth: 8 } } }, scales: { x: { stacked: true }, y: { beginAtZero: true, stacked: true } } } });
    } else if (empMenu === "sakit") {
      const labels = empHistory.sakit.map(h => h.bulan).reverse();
      const totals = empHistory.sakit.map(h => h.totalPerBulan).reverse();
      new Chart(ctx, { type: "bar", data: { labels, datasets: [{ label: "Frekuensi Sakit/Izin", data: totals, backgroundColor: "#3498db", borderRadius: 6 }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, position: "top", labels: { usePointStyle: true, boxWidth: 8 } } } } });
    } else if (empMenu === "pwp") {
      const labels = empHistory.pwp.map(h => h.bulan).reverse();
      const totals = empHistory.pwp.map(h => h.totalPerBulan).reverse();
      new Chart(ctx, { type: "bar", data: { labels, datasets: [{ label: "Total PWP", data: totals, backgroundColor: "#14b8a6", borderRadius: 6 }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: true, position: "top", labels: { usePointStyle: true, boxWidth: 8 } } } } });
    }
  };

  const LEGEND_OPTS = { display: true, position: "top", labels: { usePointStyle: true, boxWidth: 8 } };
  const CHART_COLORS = ["#e74c3c", "#3498db", "#f39c12", "#2ecc71", "#9b59b6", "#1abc9c", "#e20074", "#6366f1", "#14b8a6", "#e67e22"];

  const renderSalesChart = (periods) => {
    const canvas = document.getElementById("salesChartCanvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const existingChart = Chart.getChart("salesChartCanvas");
    if (existingChart) existingChart.destroy();

    const panel = salesChartData?.panel || "sales";
    const src = salesChartData?.rows || empHistory.sales.map(h => ({ periode: h.bulan, totalMemberSales: h.totalMemberSales, totalHourlySales: h.totalHourlySales, ratio: h.ratio }));
    const rows = src.filter(h => periods.includes(h.periode)).sort((a, b) => (a.periode || '').localeCompare(b.periode || ''));
    if (rows.length === 0) return;

    const labels = rows.map(h => h.periode);
    let datasets = [];
    let scales = { y: { beginAtZero: true } };

    if (panel === "sales") {
      datasets = [
        { label: "Sales Member", data: rows.map(h => h.totalMemberSales), backgroundColor: "#e20074", borderRadius: 6 },
        { label: "Sales Hourly", data: rows.map(h => h.totalHourlySales), backgroundColor: "#6366f1", borderRadius: 6 },
        { label: "% Member", data: rows.map(h => h.ratio), type: "line", borderColor: "#9333ea", backgroundColor: "#9333ea", tension: 0.3, yAxisID: "y1" }
      ];
      scales.y1 = { beginAtZero: true, position: "right", grid: { drawOnChartArea: false }, ticks: { callback: v => v + "%" } };
    } else if (panel === "shortage") {
      datasets = [
        { label: "Short", data: rows.map(h => h.short), backgroundColor: "#e74c3c", borderRadius: 6 },
        { label: "Over", data: rows.map(h => h.over), backgroundColor: "#3498db", borderRadius: 6 }
      ];
    } else if (panel === "ecobag") {
      datasets = [
        { label: "Large", data: rows.map(h => h.la), backgroundColor: "#e74c3c", borderRadius: 6 },
        { label: "Medium", data: rows.map(h => h.me), backgroundColor: "#f39c12", borderRadius: 6 },
        { label: "Small", data: rows.map(h => h.sm), backgroundColor: "#3498db", borderRadius: 6 }
      ];
    } else if (panel === "member") {
      datasets = [{ label: "Total Member", data: rows.map(h => h.total), backgroundColor: "#C80082", borderRadius: 6 }];
    } else if (panel === "sp") {
      const kinds = salesChartData?.kinds || [];
      datasets = kinds.map((k, i) => ({ label: k, data: rows.map(h => (h.byJenis && h.byJenis[k]) || 0), backgroundColor: CHART_COLORS[i % CHART_COLORS.length], borderRadius: 6 }));
      scales.x = { stacked: true };
      scales.y = { beginAtZero: true, stacked: true };
    }

    new Chart(ctx, {
      type: "bar",
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: LEGEND_OPTS },
        scales
      }
    });
  };

  const getPhotoUrl = (fileId, nama) => {
    if (fileId && fileId.trim() !== "") return `https://drive.google.com/thumbnail?id=${fileId.trim()}&sz=w300`;
    return `https://ui-avatars.com/api/?name=${encodeURIComponent(nama)}&background=FCE7F3&color=E20074&bold=true`;
  };

  // -------------------------------------------------------------
  // PETA NAMA RESMI: ejaan yang ditampilkan SELALU diambil dari
  // Direktori Staff (tabel nik) sebagai sumber kebenaran, supaya
  // "HUSNITA FEBIANA" dan "Husnita Febiana" tampil seragam di semua
  // panel walau data mentah di sheet lain beda kapitalisasi/spasi.
  // -------------------------------------------------------------
  const namaCanonicalMap = {};
  allKaryawan.forEach(k => {
    if (k.nama) namaCanonicalMap[normName(k.nama)] = k.nama;
  });
  const resolveNama = (raw) => namaCanonicalMap[normName(raw)] || toTitleCase(raw);

  // -------------------------------------------------------------
  // LOGIKA DIREKTORI STAFF: PENGELOMPOKAN & FILTER
  // -------------------------------------------------------------
  const uniqueUnders = [...new Set(allKaryawan.map(k => k.under || "OTHERS"))].sort();
  const uniqueStatuses = [...new Set(allKaryawan.map(k => k.status || "UNKNOWN"))].sort();

  const filteredKaryawanDir = allKaryawan.filter(k => {
    const matchSearch = (k.nama?.toLowerCase() || "").includes(dirSearch.toLowerCase()) || (k.nik?.toLowerCase() || "").includes(dirSearch.toLowerCase());
    const matchStatus = dirStatus ? (k.status || "UNKNOWN") === dirStatus : true;
    const matchUnder = dirUnder ? (k.under || "OTHERS") === dirUnder : true;
    return matchSearch && matchStatus && matchUnder;
  });

  const isFolderView = !dirSearch && !dirStatus && !dirUnder;

  // -------------------------------------------------------------
  // LOGIKA GLOBAL PANEL LAINNYA
  // -------------------------------------------------------------
  const getFilteredGlobalData = () => {
    if (activePanel === "shortage") {
      const map = {};
  
      const tambahEntriShortage = (namaKasirRaw, periode, nominal, tanggal, pos, shiftLabel) => {
        if (!namaKasirRaw) return;
        if (filterBulan && periode !== filterBulan) return;
        const namaKasir = resolveNama(namaKasirRaw);
        if (searchNama && !namaKasir.toLowerCase().includes(searchNama.toLowerCase())) return;
  
        const key = normName(namaKasirRaw) + "||" + periode;
        if (!map[key]) map[key] = { nama: namaKasir, periode: periode, totalShort: 0, totalOver: 0, frekuensi: 0, details: [] };
  
        map[key].frekuensi++;
        if (nominal < 0) map[key].totalShort += nominal;
        if (nominal > 0) map[key].totalOver += nominal;
        map[key].details.push({ tanggal, pos, shift: shiftLabel, nominal });
      };
  
      rawShortage.forEach(r => {
        const nomPagi = parseInt(r.short_over_shift_pagi) || 0;
        const nomSiang = parseInt(r.short_over_shift_siang) || 0;
        tambahEntriShortage(r.nama, r.periode, nomPagi, r.tanggal, r.pos, "PAGI");
        tambahEntriShortage(r.nama_1, r.periode, nomSiang, r.tanggal, r.pos, "SIANG");
      });
  
      return Object.values(map).sort((a, b) => (b.periode || '').localeCompare(a.periode || ''));
    }
    
    if (activePanel === "ecobag") return rawEcobag.filter(r => (!filterBulan || r.year_month === filterBulan || r.month === filterBulan) && (!searchNama || resolveNama(r.staff_name).toLowerCase().includes(searchNama.toLowerCase())) && ((showL && r.bag_la > 0) || (showM && r.bag_me > 0) || (showS && r.bag_sm > 0) || (!showL && !showM && !showS)) );
    
    if (activePanel === "member") { const map = {}; rawMember.forEach(r => { if (!r.nama) return; if (filterBulan && r.bulan !== filterBulan) return; const namaResolved = resolveNama(r.nama); if (searchNama && !namaResolved.toLowerCase().includes(searchNama.toLowerCase())) return; const key = normName(r.nama) + "||" + r.bulan; if (!map[key]) map[key] = { nama: namaResolved, bulan: r.bulan, total: 0 }; map[key].total += parseInt(r.qty) || 0; }); return Object.values(map).sort((a,b)=>(b.bulan||'').localeCompare(a.bulan||'')); }
    
    if (activePanel === "sakit") return rawSakit.filter(r => (!filterBulan || r.bulan === filterBulan) && (!filterTipe || r.keterangan === filterTipe) && (!searchNama || resolveNama(r.nama).toLowerCase().includes(searchNama.toLowerCase())) );
    
    if (activePanel === "sp") return rawSpBa.filter(r => (!filterBulan || r.bulan === filterBulan) && (!filterTipe || r.surat_pernyataan === filterTipe) && (!searchNama || resolveNama(r.nama).toLowerCase().includes(searchNama.toLowerCase())) );
    
    if (activePanel === "sales") {
      // WAJIB dedupe: baris dobel di sheet (sisa sync ganda / baris dengan varian
      // id_swipe untuk hari yang sama) akan terhitung 2x di total hourly —
      // contoh kasus: Dayana Grun 2026-09 (476 jt vs 298 jt di database).
      const mFiltered = dedupeSalesRows(
        rawSalesMember.filter(r => (!filterBulan || r.periode === filterBulan) && (!searchNama || resolveNama(r.nama).toLowerCase().includes(searchNama.toLowerCase())))
      );
      const hFiltered = dedupeSalesRows(
        rawSalesHourly.filter(r => (!filterBulan || r.periode === filterBulan) && (!searchNama || resolveNama(r.nama).toLowerCase().includes(searchNama.toLowerCase())))
      );
  
      // Build lookup map untuk total hourly per nama+periode (single pass)
      const hourlyTotals = {};
      hFiltered.forEach(r => {
        if (!r.nama) return;
        const key = normName(r.nama) + '||' + r.periode;
        if (!hourlyTotals[key]) hourlyTotals[key] = { totalSales: 0, totalCount: 0 };
        hourlyTotals[key].totalSales += parseFloat(r.total_sales) || 0;
        hourlyTotals[key].totalCount += parseInt(r.count_transaksi) || 0;
      });
  
  // Aggregate per tanggal+pos untuk details
  let memberMap = {};
  mFiltered.forEach(r => {
    if (!r.nama) return;
    const tgl = normalizeTgl(r.tanggal, 'DMY'); if (!tgl) return;
    const pos = r.pos || '-';
    const key = normName(r.nama) + '|' + tgl + '|' + pos;
    if (!memberMap[key]) memberMap[key] = { sales: 0, periode: r.periode || '', namaRaw: r.nama };
    memberMap[key].sales += parseFloat(r.total_sales) || 0;
  });
  let hourlyMap = {};
  hFiltered.forEach(r => {
    if (!r.nama) return;
    const tgl = normalizeTgl(r.tanggal, 'DMY'); if (!tgl) return;
    const pos = r.pos || '-';
    const key = normName(r.nama) + '|' + tgl + '|' + pos;
    if (!hourlyMap[key]) hourlyMap[key] = { sales: 0, count: 0, pos: pos, periode: r.periode || '', namaRaw: r.nama };
    hourlyMap[key].sales += parseFloat(r.total_sales) || 0;
    hourlyMap[key].count += parseInt(r.count_transaksi) || 0;
  });
  
  const allKeys = new Set([...Object.keys(memberMap), ...Object.keys(hourlyMap)]);
  let groups = {};
  allKeys.forEach(key => {
    const parts = key.split('|');
    const namaKeyPart = parts[0];
    const tgl = parts[1];
    const pos = parts[2];
    const m = memberMap[key] || { sales: 0, periode: '', namaRaw: '' };
    const h = hourlyMap[key] || { sales: 0, count: 0, pos: '-', periode: '', namaRaw: '' };
    const periode = m.periode || h.periode || 'Unknown';
    const namaResolved = resolveNama(m.namaRaw || h.namaRaw);
    const gKey = namaKeyPart + '||' + periode;
    if (!groups[gKey]) groups[gKey] = { nama: namaResolved, periode, totalMemberSales: 0, details: [] };
    groups[gKey].totalMemberSales += m.sales;
    groups[gKey].details.push({ tanggal: tgl, pos: pos || h.pos || '-', memberSales: m.sales, hourlySales: h.sales, count: h.count, avgTransaction: h.count > 0 ? Math.round(h.sales / h.count) : 0 });
  });

  // Assign totalHourlySales dan totalCount dari lookup map
  Object.keys(groups).forEach(gKey => {
    const g = groups[gKey];
    const totals = hourlyTotals[gKey] || { totalSales: 0, totalCount: 0 };
    g.totalHourlySales = totals.totalSales;
    g.totalCount = totals.totalCount;
  });
  
   return Object.values(groups).map(g => {
      g.details.sort((a, b) => (b.tanggal || '').localeCompare(a.tanggal || '') || (a.pos || '').localeCompare(b.pos || ''));
     g.selisih = Math.round((g.totalHourlySales - g.totalMemberSales) * 100) / 100;
     g.ratio = g.totalHourlySales > 0 ? Math.round((g.totalMemberSales / g.totalHourlySales) * 1000) / 10 : 0;
     g.avgTransaction = g.totalCount > 0 ? Math.round(g.totalHourlySales / g.totalCount) : 0;
     return g;
   }).sort((a, b) => b.periode.localeCompare(a.periode));
}

    if (activePanel === "pwp") {
      const map = {};
      dedupePwpRows(rawPwp).forEach(r => {
        if (!r.nama) return;
        if (filterBulan && r.periode !== filterBulan) return;
        const namaResolved = resolveNama(r.nama);
        if (searchNama && !namaResolved.toLowerCase().includes(searchNama.toLowerCase())) return;
 
        // Dedupe dilakukan di atas via dedupePwpRows(rawPwp)
 
        const key = normName(r.nama) + "||" + r.periode;
        if (!map[key]) map[key] = { nama: namaResolved, periode: r.periode, totalQty: 0, details: [] };
        const qty = parseInt(r.qty) || 0;
        map[key].totalQty += qty;
        map[key].details.push({ tanggal: r.tanggal, sku: r.sku_produk, produk: r.nama_barang, qty });
      });
      return Object.values(map).sort((a, b) => (b.periode || '').localeCompare(a.periode || ''));
    }
 
    return [];
  };
  
  const filteredData = getFilteredGlobalData();

  // -------------------------------------------------------------
  // SORT ASCENDING/DESCENDING: klik header kolom total untuk urutkan
  // -------------------------------------------------------------
  const handleSort = (key) => {
    setSortConfig(prev => {
      if (prev.key === key) {
        return { key, direction: prev.direction === "asc" ? "desc" : "asc" };
      }
      return { key, direction: "desc" };
    });
  };

  const sortIndicator = (key) => {
    if (sortConfig.key !== key) return "";
    return sortConfig.direction === "asc" ? " ▲" : " ▼";
  };

  const sortedData = (() => {
    if (!sortConfig.key) return filteredData;
    const arr = [...filteredData];
    arr.sort((a, b) => {
      const rawA = a[sortConfig.key];
      const rawB = b[sortConfig.key];
      const numA = parseFloat(rawA);
      const numB = parseFloat(rawB);
      const bothNumeric = rawA !== null && rawA !== undefined && rawA !== "" &&
                           rawB !== null && rawB !== undefined && rawB !== "" &&
                           !isNaN(numA) && !isNaN(numB);
      const cmp = bothNumeric ? (numA - numB) : String(rawA || "").localeCompare(String(rawB || ""));
      return sortConfig.direction === "asc" ? cmp : -cmp;
    });
    return arr;
  })();


  // -------------------------------------------------------------
  // DAFTAR PERIODE UNIK PER PANEL (UNTUK DROPDOWN FILTER PERIODE)
  // -------------------------------------------------------------
  const getPeriodeOptions = () => {
    let values = [];
    if (activePanel === "shortage") {
      values = rawShortage.map(r => r.periode);
    } else if (activePanel === "ecobag") {
      values = rawEcobag.map(r => r.year_month || r.month);
    } else if (activePanel === "member") {
      values = rawMember.map(r => r.bulan);
    } else if (activePanel === "sakit") {
      values = rawSakit.map(r => r.bulan);
    } else if (activePanel === "sp") {
      values = rawSpBa.map(r => r.bulan);
    } else if (activePanel === "sales") {
      values = [...rawSalesMember.map(r => r.periode), ...rawSalesHourly.map(r => r.periode)];
    } else if (activePanel === "pwp") {
      values = rawPwp.map(r => r.periode);
    }
    return [...new Set(values.filter(v => v !== null && v !== undefined && String(v).trim() !== ""))]
      .sort((a, b) => String(b).localeCompare(String(a)));
  };

  const periodeOptions = getPeriodeOptions();

  const getGlobalSummary = () => {
    let card1 = 0, card2 = 0, card3 = 0, card4 = 0, card5 = 0;
    
    if (activePanel === "sales") {
      // PERBAIKAN: total sales hourly = sum langsung dari raw data yang sudah difilter (tanpa grouping tanggal)
      const mFiltered = rawSalesMember.filter(r => (!filterBulan || r.periode === filterBulan) && (!searchNama || resolveNama(r.nama).toLowerCase().includes(searchNama.toLowerCase())));
      const hFiltered = rawSalesHourly.filter(r => (!filterBulan || r.periode === filterBulan) && (!searchNama || resolveNama(r.nama).toLowerCase().includes(searchNama.toLowerCase())));
      
      card1 = mFiltered.reduce((sum, r) => sum + (parseFloat(r.total_sales) || 0), 0);
      card2 = hFiltered.reduce((sum, r) => sum + (parseFloat(r.total_sales) || 0), 0);
      card4 = hFiltered.reduce((sum, r) => sum + (parseInt(r.count_transaksi) || 0), 0);
      card3 = card2 > 0 ? Math.round((card1 / card2) * 1000) / 10 : 0;
      card5 = card4 > 0 ? Math.round(card2 / card4) : 0;
    } else {
      filteredData.forEach(r => {
        if (activePanel === "shortage") { 
          card1 += Math.abs(r.totalShort || 0); 
          card2 += (r.totalOver || 0); 
        }
        if (activePanel === "ecobag") card1 += r.total || 0;
        if (activePanel === "member") card1 += r.total || 0;
        if (activePanel === "pwp") card1 += r.totalQty || 0;
      });
    }
    
    return { card1, card2, card3, card4, card5 };
  };
  
  if (!isSupervisorLoggedIn) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#fffcfd] p-6">
        <div className="w-full max-w-sm bg-white rounded-[2rem] shadow-xl p-8 relative">
          <div className="absolute top-4 right-4">
            <a href="/" className="text-[10px] font-bold text-gray-500 bg-gray-100 hover:bg-gray-200 px-3 py-1.5 rounded-xl transition-colors">
              ← Kembali ke Portal
            </a>
          </div>
          <div className="bg-[#e20074] w-16 h-16 rounded-2xl mx-auto flex items-center justify-center mb-6 shadow-lg">
            <span className="text-white text-2xl">📊</span>
          </div>
          <h1 className="text-xl font-extrabold text-center text-gray-900 mb-1">Panel Supervisor</h1>
          <p className="text-xs text-center text-gray-400 mb-8">Akses terbatas — khusus Supervisor/TRC terdaftar</p>
 
          <form onSubmit={prosesLoginSupervisor} className="space-y-4">
            <input
              type="text" placeholder="NIK" value={supNik}
              onChange={(e) => setSupNik(e.target.value)}
              className="w-full px-4 py-3.5 rounded-2xl bg-gray-50 border border-gray-100 outline-none focus:ring-2 focus:ring-pink-400 text-sm"
            />
            <input
              type="password" placeholder="ID Swipe" value={supPassword}
              onChange={(e) => setSupPassword(e.target.value)}
              className="w-full px-4 py-3.5 rounded-2xl bg-gray-50 border border-gray-100 outline-none focus:ring-2 focus:ring-pink-400 text-sm"
            />
            {supLoginError && (
              <div className="text-xs font-semibold text-red-600 bg-red-50 p-3 rounded-xl">{supLoginError}</div>
            )}
            <button
              type="submit" disabled={supLoginLoading}
              className="w-full py-3.5 bg-[#e20074] text-white font-bold rounded-2xl shadow-lg shadow-pink-200 disabled:opacity-60"
            >
              {supLoginLoading ? "Memverifikasi..." : "Masuk Panel"}
            </button>
          </form>
        </div>
      </div>
    );
  }
 
  const gSum = getGlobalSummary();
 
  return (
    <div className="min-h-screen bg-[#f8f9fc] font-sans flex text-gray-800">
      
      <style jsx global>{`
        @keyframes slideUpFade { 0% { opacity: 0; transform: translateY(30px); } 100% { opacity: 1; transform: translateY(0); } }
        @keyframes popIn { 0% { opacity: 0; transform: scale(0.9); } 100% { opacity: 1; transform: scale(1); } }
        @keyframes fadeInScale { 0% { opacity: 0; transform: scale(0.95); } 100% { opacity: 1; transform: scale(1); } }
        .anim-slide-up { animation: slideUpFade 0.6s cubic-bezier(0.16, 1, 0.3, 1) forwards; opacity: 0; }
        .anim-pop-in { animation: popIn 0.4s cubic-bezier(0.16, 1, 0.3, 1) forwards; }
        .anim-fade-in { animation: fadeInScale 0.5s ease-out forwards; }
        .delay-100 { animation-delay: 100ms; }
        .glass-card { background: rgba(255, 255, 255, 0.85); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); border: 1px solid rgba(255,255,255,0.6); }
        
        body { overflow: ${activeModalData ? 'hidden' : 'auto'}; }
      `}</style>

      {/* OVERLAY: di layar HP, klik di luar sidebar menutup sidebar (tidak perlu tombol ✕) */}
      {sidebarOpen && (
        <div
          onClick={() => setSidebarOpen(false)}
          className="fixed inset-0 bg-black/50 z-40 md:hidden"
          aria-hidden="true"
        ></div>
      )}

      <aside className={`fixed inset-y-0 left-0 w-64 bg-white shadow-2xl z-50 transform transition-transform duration-300 ${sidebarOpen ? "translate-x-0" : "-translate-x-full md:translate-x-0"}`}>
        <div className="bg-[#e20074] p-5 text-white flex items-center justify-between"><div className="flex items-center gap-2 font-black text-sm tracking-wider"><span className="bg-white text-[#e20074] px-2 py-1 rounded-lg font-black shadow-sm">AEON</span> TRC PANEL</div><button onClick={() => setSidebarOpen(false)} className="md:hidden text-white font-bold text-xl">✕</button></div>
        <nav className="p-4 space-y-2 overflow-y-auto h-[calc(100vh-80px)]">
          {[{ id: "dir", label: "Direktori Staff", icon: "👥" }, { id: "shortage", label: "Monitoring Shortage", icon: "⚠️" }, { id: "ecobag", label: "Monitoring Ecobag", icon: "🛍️" }, { id: "member", label: "Monitoring Member", icon: "💳" }, { id: "sales", label: "Sales Ratio", icon: "💰" }, { id: "pwp", label: "PWP Kasir", icon: "🎯" }, { id: "sp", label: "Surat Pernyataan (SP)", icon: "📄" }, { id: "sakit", label: "Absensi Sakit/Izin", icon: "🏥" }, { id: "audit", label: "Audit Clinic", icon: "🩺" }].map(menu => (
            <button key={menu.id} onClick={() => { setActivePanel(menu.id); setSelectedKaryawan(null); setSidebarOpen(false); }} className={`w-full flex items-center gap-3 px-4 py-3.5 rounded-xl font-bold text-xs uppercase tracking-wide transition-all ${activePanel === menu.id && !selectedKaryawan ? "bg-[#e20074] text-white shadow-lg shadow-pink-500/30" : "text-gray-500 hover:bg-pink-50 hover:text-[#e20074]"}`}><span>{menu.icon}</span> {menu.label}</button>
          ))}
          
          <div className="pt-6 border-t border-gray-100 mt-6 pb-6">
            <p className="text-[9px] font-black uppercase tracking-wider text-gray-400 px-4 mb-3 cursor-pointer" onClick={() => setIsSyncMenuOpen(!isSyncMenuOpen)}>
              Sync Data {isSyncMenuOpen ? "▼" : "▶"}
            </p>
            {isSyncMenuOpen && (
              <>
                <button onClick={handleSyncKasir} disabled={syncStatus.loading} className="w-full flex items-center gap-3 px-4 py-3 text-gray-500 hover:bg-pink-50 hover:text-[#e20074] rounded-xl font-bold text-xs uppercase transition">🔄 {syncStatus.loading ? "Loading..." : "Sync All"}</button>
                <button onClick={() => handleSyncTable('nik')} className="w-full flex items-center gap-3 px-4 py-3 text-gray-500 hover:bg-pink-50 hover:text-[#e20074] rounded-xl font-bold text-xs uppercase transition">📄 Sync NIK</button>
                <button onClick={() => handleSyncTable('pwp_kasir')} className="w-full flex items-center gap-3 px-4 py-3 text-gray-500 hover:bg-pink-50 hover:text-[#e20074] rounded-xl font-bold text-xs uppercase transition">🎯 Sync PWP Kasir</button>
                <button onClick={() => handleSyncTable('sales_member')} className="w-full flex items-center gap-3 px-4 py-3 text-gray-500 hover:bg-pink-50 hover:text-[#e20074] rounded-xl font-bold text-xs uppercase transition">💰 Sync Sales Member</button>
                <button onClick={() => handleSyncTable('sales_hourly')} className="w-full flex items-center gap-3 px-4 py-3 text-gray-500 hover:bg-pink-50 hover:text-[#e20074] rounded-xl font-bold text-xs uppercase transition">⏰ Sync Sales Hourly</button>
                <button onClick={() => handleSyncTable('shortage_per_day')} className="w-full flex items-center gap-3 px-4 py-3 text-gray-500 hover:bg-pink-50 hover:text-[#e20074] rounded-xl font-bold text-xs uppercase transition">⚠️ Sync Shortage</button>
              
                <button onClick={() => handleSyncTable('ecobag_per_day')} className="w-full flex items-center gap-3 px-4 py-3 text-gray-500 hover:bg-pink-50 hover:text-[#e20074] rounded-xl font-bold text-xs uppercase transition">🛍️ Sync Ecobag</button>
                <button onClick={() => handleSyncTable('member_per_day')} className="w-full flex items-center gap-3 px-4 py-3 text-gray-500 hover:bg-pink-50 hover:text-[#e20074] rounded-xl font-bold text-xs uppercase transition">💳 Sync Member</button>
                <button onClick={() => handleSyncTable('sp_ba_per_day')} className="w-full flex items-center gap-3 px-4 py-3 text-gray-500 hover:bg-pink-50 hover:text-[#e20074] rounded-xl font-bold text-xs uppercase transition">📄 Sync SP BA</button>
                <button onClick={() => handleSyncTable('sakit_per_day')} className="w-full flex items-center gap-3 px-4 py-3 text-gray-500 hover:bg-pink-50 hover:text-[#e20074] rounded-xl font-bold text-xs uppercase transition">🏥 Sync Sakit</button>
              </>
            )}
          </div>
        </nav>
      </aside>

      <main className="flex-1 md:ml-64 min-w-0 p-6 anim-fade-in relative">
        
        {/* HEADER GRADIENT */}
        <header className="flex flex-wrap items-center justify-between gap-4 bg-gradient-to-r from-[#e20074] to-[#ff1a8c] text-white px-6 py-5 rounded-[2rem] shadow-[0_10px_40px_-10px_rgba(226,0,116,0.5)] mb-8 relative overflow-hidden">
          <div className="absolute top-0 right-0 w-64 h-64 bg-white opacity-5 rounded-full blur-3xl -mr-20 -mt-20"></div>
          <div className="flex items-center gap-4 relative z-10"><button onClick={() => setSidebarOpen(true)} className="md:hidden text-2xl">☰</button><h2 className="font-black text-lg uppercase tracking-wide">{selectedKaryawan ? `Profil: ${selectedKaryawan.nama}` : activePanel === "dir" ? "Direktori Karyawan DPM" : `Panel ${activePanel}`}</h2></div>
          <div className="flex items-center gap-2 relative z-10 flex-wrap">
            <a href="/" className="bg-white/25 hover:bg-white/40 backdrop-blur-md text-white px-4 py-2.5 rounded-xl font-bold text-xs uppercase tracking-wider transition shadow-sm">← Kembali ke Portal</a>
            <button onClick={() => setAiOpen(!aiOpen)} className={`px-4 py-2.5 rounded-xl font-black text-xs uppercase transition shadow-md flex items-center gap-1.5 ${aiOpen ? 'bg-indigo-600 text-white' : 'bg-white text-indigo-600'}`}><span>🤖</span> AI Assistant</button>
            <button onClick={exportAllPanels} className="bg-white text-[#e20074] hover:bg-pink-50 px-4 py-2.5 rounded-xl font-black text-xs uppercase transition shadow-md flex items-center gap-1.5"><span>📊</span> Export Semua Excel</button>
            {selectedKaryawan && <button onClick={() => { setActivePanel("dir"); setSelectedKaryawan(null); }} className="bg-white/20 hover:bg-white/30 backdrop-blur-md text-white px-4 py-2.5 rounded-xl font-bold text-xs uppercase transition shadow-sm">← Kembali</button>}
            <a href="/absensi" className="bg-white/20 hover:bg-white/30 backdrop-blur-md text-white px-4 py-2.5 rounded-xl font-bold text-xs uppercase transition shadow-sm">Absensi</a>
            <a href="/kasir" className="bg-white/20 hover:bg-white/30 backdrop-blur-md text-white px-4 py-2.5 rounded-xl font-bold text-xs uppercase transition shadow-sm">Kasir</a>
          </div>
        </header>
 
        {syncStatus.message && (
          <div className={`-mt-4 mb-6 text-xs font-bold px-4 py-3 rounded-xl ${syncStatus.loading ? 'bg-blue-50 text-blue-600' : syncStatus.success ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-700'}`}>
            {syncStatus.loading && "⏳ "}{syncStatus.message}
          </div>
        )}

        {!loading && loadStage && loadedTables.length < 9 && (
          <div className="-mt-4 mb-6 text-xs font-bold px-4 py-3 rounded-xl bg-indigo-50 text-indigo-600 flex items-center gap-2">
            <span className="w-4 h-4 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin shrink-0"></span>
            <span>{loadStage} ({loadedTables.length}/9 tabel)</span>
          </div>
        )}

        {/* BANNER CACHE: data tampil instan dari IndexedDB lalu diperbarui di belakang */}
        {!loading && cacheInfo && (
          <div className="-mt-4 mb-6 text-xs font-bold px-4 py-3 rounded-xl bg-amber-50 text-amber-700 flex flex-wrap items-center gap-2">
            <span>⚡{cacheInfo.refreshing ? ` Ditampilkan dari cache (disimpan ${formatSavedAt(cacheInfo.saved)}) — memperbarui data terbaru di belakang…` : ` Data diperbarui (${formatSavedAt(cacheInfo.saved)})`}</span>
            {cacheInfo.refreshing && <span className="w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin shrink-0"></span>}
          </div>
        )}
        {!loading && Object.keys(loadErrors).length > 0 && (
          <div className="-mt-4 mb-6 text-xs font-bold px-4 py-3 rounded-xl bg-red-50 text-red-600 space-y-2">
            <p>Gagal memuat: {Object.keys(loadErrors).join(", ")}</p>
            <div className="flex flex-wrap gap-2">
              {Object.keys(loadErrors).map(t => (
                <button key={t} onClick={() => fetchGlobalData(t)} className="bg-white border border-red-200 px-3 py-1.5 rounded-lg hover:bg-red-100">Coba lagi: {t}</button>
              ))}
            </div>
          </div>
        )}


        {loading ? ( <div className="flex flex-col items-center justify-center py-40 gap-3"><div className="w-12 h-12 border-4 border-[#e20074] border-t-transparent rounded-full animate-spin"></div><p className="text-gray-400 font-bold text-xs tracking-widest uppercase animate-pulse">Memuat Database...</p></div> ) : (
          <>
            {/* ========================================================= */}
            {/* VIEW 1: DIREKTORI STAFF DENGAN FILTER & FOLDER LEADER     */}
            {/* ========================================================= */}
            {activePanel === "dir" && !selectedKaryawan && (
              <div className="space-y-6 anim-slide-up">
                
                {/* FILTER BAR DIREKTORI */}
                <div className="glass-card p-5 rounded-[2rem] shadow-sm flex flex-wrap items-end gap-4">
                  <div className="flex flex-col gap-1.5 flex-1 min-w-[140px]">
                    <label className="text-[9px] font-black tracking-wider uppercase text-gray-400">Pencarian Cepat</label>
                    <input type="text" placeholder="Nama / NIK..." value={dirSearch} onChange={(e) => setDirSearch(e.target.value)} className="p-3.5 border border-white/60 rounded-xl bg-white/50 outline-none text-xs font-bold focus:ring-2 focus:ring-pink-400" />
                  </div>
                  <div className="flex flex-col gap-1.5 min-w-[140px]">
                    <label className="text-[9px] font-black tracking-wider uppercase text-gray-400">Filter Status</label>
                    <select value={dirStatus} onChange={(e) => setDirStatus(e.target.value)} className="p-3.5 border border-white/60 rounded-xl bg-white/50 outline-none text-xs font-bold focus:ring-2 focus:ring-pink-400 cursor-pointer">
                      <option value="">Semua Status</option>
                      {uniqueStatuses.map(s => <option key={s} value={s}>{s}</option>)}
                    </select>
                  </div>
                  <div className="flex flex-col gap-1.5 min-w-[140px]">
                    <label className="text-[9px] font-black tracking-wider uppercase text-gray-400">Filter Under (Leader)</label>
                    <select value={dirUnder} onChange={(e) => setDirUnder(e.target.value)} className="p-3.5 border border-white/60 rounded-xl bg-white/50 outline-none text-xs font-bold focus:ring-2 focus:ring-pink-400 cursor-pointer">
                      <option value="">Semua Leader</option>
                      {uniqueUnders.map(u => <option key={u} value={u}>{u}</option>)}
                    </select>
                  </div>
                  <button onClick={() => { setDirSearch(""); setDirStatus(""); setDirUnder(""); }} className="bg-white/80 hover:bg-pink-50 hover:text-[#e20074] border px-5 py-3.5 rounded-xl text-xs font-bold transition shadow-sm">Reset</button>
                </div>

                {/* KONDISI: TAMPILKAN FOLDER LEADER ATAU DAFTAR KARYAWAN */}
                {isFolderView ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 anim-pop-in">
                    {uniqueUnders.map(under => {
                      const count = allKaryawan.filter(k => (k.under || "OTHERS") === under).length;
                      return (
                        <div key={under} onClick={() => setDirUnder(under)} className="glass-card p-6 rounded-[2rem] shadow-md shadow-pink-500/5 border-b-4 border-b-[#e20074] cursor-pointer hover:-translate-y-1.5 hover:shadow-xl hover:shadow-[#e20074]/10 transition-all active:scale-95 group">
                          <div className="flex items-center justify-between mb-4">
                            <div className="w-12 h-12 rounded-2xl bg-pink-50 flex items-center justify-center text-[#e20074] text-xl group-hover:scale-110 transition-transform">📁</div>
                            <span className="bg-gray-100 text-gray-500 text-[10px] font-black px-3 py-1 rounded-full">{count} Staff</span>
                          </div>
                          <p className="text-[9px] font-bold text-gray-400 uppercase tracking-widest mb-1">Under Leader</p>
                          <h3 className="text-lg font-black text-gray-800 break-words leading-tight">{under}</h3>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="glass-card p-6 rounded-[2.5rem] shadow-xl shadow-gray-200/50 anim-pop-in">
                    <div className="flex justify-between items-center mb-6 border-b pb-4">
                      <div>
                        <h3 className="font-black text-sm text-[#e20074] uppercase tracking-widest mb-1">Hasil Filter Staff</h3>
                        <p className="text-xs text-gray-500 font-bold">Ditemukan {filteredKaryawanDir.length} Karyawan</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button onClick={() => exportToExcel(filteredKaryawanDir, "Direktori_Staff", "Staff")} className="bg-[#e20074] text-white hover:bg-pink-700 px-3.5 py-2 rounded-xl text-xs font-black uppercase transition shadow-sm">Export Staff ke Excel</button>
                        <button onClick={() => { setDirSearch(""); setDirStatus(""); setDirUnder(""); }} className="bg-gray-100 hover:bg-gray-200 px-4 py-2 rounded-xl text-xs font-bold uppercase transition">← Kembali ke Grup</button>
                      </div>
                    </div>
                    
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                      {filteredKaryawanDir.map(k => (
                        <div key={k.nik} onClick={() => handleKaryawanClick(k)} className="bg-white/60 hover:bg-white p-4 rounded-[1.5rem] border border-gray-100 shadow-sm text-center cursor-pointer transition-all duration-300 hover:-translate-y-1.5 hover:shadow-lg hover:shadow-pink-500/10 group active:scale-95">
                          <img src={getPhotoUrl(k.file_id, k.nama)} onError={(e) => { e.currentTarget.src = `https://ui-avatars.com/api/?name=${encodeURIComponent(k.nama)}&background=FCE7F3&color=E20074&bold=true`; }} referrerPolicy="no-referrer" className="w-20 h-24 object-cover rounded-[1.2rem] mx-auto border-2 border-gray-100 group-hover:border-[#e20074] shadow-sm transition-colors" alt={k.nama} />
                          <h4 className="font-extrabold text-xs text-gray-800 mt-3 leading-snug break-words max-w-full px-1 group-hover:text-[#e20074] transition-colors">{k.nama}</h4>
                          <p className="text-[10px] text-gray-400 font-bold mt-1 bg-gray-50/80 inline-block px-2 py-0.5 rounded-md">NIK: {k.nik}</p>
                          {k.status && <p className={`text-[8px] font-black uppercase mt-1.5 px-2 py-0.5 rounded-full inline-block ${k.status.includes('RESIGN') ? 'bg-red-50 text-red-500' : 'bg-green-50 text-green-600'}`}>{k.status}</p>}
                        </div>
                      ))}
                      {filteredKaryawanDir.length === 0 && (
                        <div className="col-span-full py-10 text-center text-gray-400 font-bold">Tidak ada staff yang cocok dengan filter tersebut.</div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* ========================================================= */}
            {/* PANEL LAINNYA (SHORTAGE, ECOBAG, DLL)                     */}
            {/* ========================================================= */}
            {["shortage", "ecobag", "member", "sales", "pwp", "sakit", "sp"].includes(activePanel) && !selectedKaryawan && (
              <div className="space-y-6 anim-slide-up">
                <div className="glass-card p-5 rounded-[2rem] shadow-sm flex flex-wrap items-end gap-4">
                  <div className="flex flex-col gap-1.5 min-w-[140px] flex-1 sm:flex-none"><label className="text-[9px] font-black tracking-wider uppercase text-gray-400">Cari Karyawan</label><input type="text" placeholder="Ketik nama..." value={searchNama} onChange={(e) => setSearchNama(e.target.value)} className="p-3.5 border border-white/60 rounded-xl bg-white/50 outline-none text-xs font-bold focus:ring-2 focus:ring-pink-400" /></div>
                  <div className="flex flex-col gap-1.5 min-w-[140px]">
                    <label className="text-[9px] font-black tracking-wider uppercase text-gray-400">Periode</label>
                    <select value={filterBulan} onChange={(e) => setFilterBulan(e.target.value)} className="p-3.5 border border-white/60 rounded-xl bg-white/50 outline-none text-xs font-bold focus:ring-2 focus:ring-pink-400 cursor-pointer">
                      <option value="">Semua Periode</option>
                      {periodeOptions.map(p => <option key={p} value={p}>{p}</option>)}
                    </select>
                  </div>
                  {["sakit", "sp"].includes(activePanel) && ( <div className="flex flex-col gap-1.5 min-w-[140px]"><label className="text-[9px] font-black tracking-wider uppercase text-gray-400">Keterangan</label><input type="text" placeholder="Sakit, SP1, BA..." value={filterTipe} onChange={(e) => setFilterTipe(e.target.value)} className="p-3.5 border border-white/60 rounded-xl bg-white/50 outline-none text-xs font-bold focus:ring-2 focus:ring-pink-400" /></div> )}
                  <button onClick={() => { setSearchNama(""); setFilterBulan(""); setFilterTipe(""); }} className="bg-white/80 hover:bg-pink-50 hover:text-[#e20074] border px-5 py-3.5 rounded-xl text-xs font-bold transition shadow-sm">Reset</button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                  <div className="glass-card p-5 rounded-[1.5rem] border-b-4 border-b-pink-500 shadow-sm"><p className="text-[9px] font-black text-gray-400 uppercase tracking-wider">Total Baris</p><h3 className="text-2xl font-black mt-1 text-gray-800">{filteredData.length}</h3></div>
                  {activePanel === "shortage" && ( <><div className="glass-card p-5 rounded-[1.5rem] border-b-4 border-b-red-500 shadow-sm"><p className="text-[9px] font-black text-gray-400 uppercase tracking-wider">Total Short</p><h3 className="text-xl font-black text-red-600 mt-1">Rp {gSum.card1.toLocaleString("id-ID")}</h3></div><div className="glass-card p-5 rounded-[1.5rem] border-b-4 border-b-green-500 shadow-sm"><p className="text-[9px] font-black text-gray-400 uppercase tracking-wider">Total Over</p><h3 className="text-xl font-black text-green-600 mt-1">Rp {gSum.card2.toLocaleString("id-ID")}</h3></div></> )}
                  {(activePanel === "ecobag" || activePanel === "member") && ( <div className="glass-card p-5 rounded-[1.5rem] border-b-4 border-b-[#e20074] shadow-sm"><p className="text-[9px] font-black text-gray-400 uppercase tracking-wider">Total Kantong/Member</p><h3 className="text-2xl font-black text-[#e20074] mt-1">{gSum.card1.toLocaleString("id-ID")}</h3></div> )}
                  {activePanel === "sales" && ( <><div className="glass-card p-5 rounded-[1.5rem] border-b-4 border-b-pink-500 shadow-sm"><p className="text-[9px] font-black text-gray-400 uppercase tracking-wider">Total Sales Member</p><h3 className="text-lg font-black text-pink-600 mt-1">{gSum.card1.toLocaleString("id-ID")}</h3></div><div className="glass-card p-5 rounded-[1.5rem] border-b-4 border-b-indigo-500 shadow-sm"><p className="text-[9px] font-black text-gray-400 uppercase tracking-wider">Total Sales Hourly</p><h3 className="text-lg font-black text-indigo-600 mt-1">{gSum.card2.toLocaleString("id-ID")}</h3></div><div className="glass-card p-5 rounded-[1.5rem] border-b-4 border-b-emerald-500 shadow-sm"><p className="text-[9px] font-black text-gray-400 uppercase tracking-wider">Total Transaksi</p><h3 className="text-lg font-black text-emerald-600 mt-1">{gSum.card4.toLocaleString("id-ID")}</h3></div><div className="glass-card p-5 rounded-[1.5rem] border-b-4 border-b-cyan-500 shadow-sm"><p className="text-[9px] font-black text-gray-400 uppercase tracking-wider">Rata-rata/Tx</p><h3 className="text-lg font-black text-cyan-600 mt-1">{gSum.card5.toLocaleString("id-ID")}</h3></div><div className="glass-card p-5 rounded-[1.5rem] border-b-4 border-b-purple-500 shadow-sm"><p className="text-[9px] font-black text-gray-400 uppercase tracking-wider">% Kontribusi Member</p><h3 className="text-lg font-black text-purple-600 mt-1">{gSum.card3}%</h3></div></> )}
                  {activePanel === "pwp" && ( <div className="glass-card p-5 rounded-[1.5rem] border-b-4 border-b-teal-500 shadow-sm"><p className="text-[9px] font-black text-gray-400 uppercase tracking-wider">Total Qty PWP</p><h3 className="text-2xl font-black text-teal-600 mt-1">{gSum.card1.toLocaleString("id-ID")}</h3></div> )}
                </div>

                <div className="glass-card rounded-[2rem] shadow-xl overflow-hidden anim-pop-in">
                  <div className="p-4 bg-white/40 border-b flex justify-between items-center text-xs font-bold text-gray-500 uppercase tracking-wider">
                    <span>{filteredData.length} Data Terangkum</span>
                    <div className="flex gap-2">
                    {activePanel === "shortage" && (
                      <button onClick={() => { const agg = {}; sortedData.forEach(r => { const p = r.periode || 'Unknown'; if (!agg[p]) agg[p] = { periode: p, short: 0, over: 0 }; agg[p].short += Math.abs(r.totalShort || 0); agg[p].over += r.totalOver || 0; }); const rows = Object.values(agg).sort((a, b) => (b.periode || '').localeCompare(a.periode || '')); const latest = rows.slice(0, 3).map(g => g.periode); setSalesChartData({ panel: "shortage", rows }); setSalesChartPeriods(latest); setActiveModalData({ type: 'global_sales_chart', data: { nama: searchNama || 'Semua Kasir', title: 'Grafik Shortage' } }); }} className="bg-indigo-500 text-white hover:bg-indigo-600 px-3 py-1.5 rounded-lg font-black text-[9px] uppercase transition shadow-sm">📊 Grafik</button>
                    )}
                    {activePanel === "sales" && (
                      <button onClick={() => { const agg = {}; sortedData.forEach(r => { const p = r.periode || 'Unknown'; if (!agg[p]) agg[p] = { periode: p, totalMemberSales: 0, totalHourlySales: 0, totalCount: 0 }; agg[p].totalMemberSales += r.totalMemberSales || 0; agg[p].totalHourlySales += r.totalHourlySales || 0; agg[p].totalCount += r.totalCount || 0; }); Object.values(agg).forEach(g => { g.ratio = g.totalHourlySales > 0 ? Math.round((g.totalMemberSales / g.totalHourlySales) * 1000) / 10 : 0; }); const rows = Object.values(agg).sort((a, b) => (b.periode || '').localeCompare(a.periode || '')); const latest = rows.slice(0, 3).map(g => g.periode); setSalesChartData({ panel: "sales", rows }); setSalesChartPeriods(latest); setActiveModalData({ type: 'global_sales_chart', data: { nama: searchNama || 'Semua Kasir', title: 'Grafik Sales Ratio' } }); }} className="bg-indigo-500 text-white hover:bg-indigo-600 px-3 py-1.5 rounded-lg font-black text-[9px] uppercase transition shadow-sm">📊 Grafik</button>
                    )}
                    {activePanel === "ecobag" && (
                      <button onClick={() => { const agg = {}; filteredData.forEach(r => { const p = r.year_month || r.month || 'Unknown'; if (!agg[p]) agg[p] = { periode: p, la: 0, me: 0, sm: 0 }; agg[p].la += r.bag_la || 0; agg[p].me += r.bag_me || 0; agg[p].sm += r.bag_sm || 0; }); const rows = Object.values(agg).sort((a, b) => (b.periode || '').localeCompare(a.periode || '')); const latest = rows.slice(0, 3).map(g => g.periode); setSalesChartData({ panel: "ecobag", rows }); setSalesChartPeriods(latest); setActiveModalData({ type: 'global_sales_chart', data: { nama: searchNama || 'Semua Kasir', title: 'Grafik Ecobag' } }); }} className="bg-indigo-500 text-white hover:bg-indigo-600 px-3 py-1.5 rounded-lg font-black text-[9px] uppercase transition shadow-sm">📊 Grafik</button>
                    )}
                    {activePanel === "member" && (
                      <button onClick={() => { const agg = {}; sortedData.forEach(r => { const p = r.bulan || 'Unknown'; if (!agg[p]) agg[p] = { periode: p, total: 0 }; agg[p].total += r.total || 0; }); const rows = Object.values(agg).sort((a, b) => (b.periode || '').localeCompare(a.periode || '')); const latest = rows.slice(0, 3).map(g => g.periode); setSalesChartData({ panel: "member", rows }); setSalesChartPeriods(latest); setActiveModalData({ type: 'global_sales_chart', data: { nama: searchNama || 'Semua Kasir', title: 'Grafik Member' } }); }} className="bg-indigo-500 text-white hover:bg-indigo-600 px-3 py-1.5 rounded-lg font-black text-[9px] uppercase transition shadow-sm">📊 Grafik</button>
                    )}
                    {activePanel === "sp" && (
                      <button onClick={() => { const agg = {}; filteredData.forEach(r => { const p = r.bulan || 'Unknown'; const j = (r.jenis_pelanggaran || 'Lainnya').trim() || 'Lainnya'; if (!agg[p]) agg[p] = { periode: p, total: 0, byJenis: {} }; agg[p].total += 1; agg[p].byJenis[j] = (agg[p].byJenis[j] || 0) + 1; }); const kinds = [...new Set(filteredData.map(r => ((r.jenis_pelanggaran || 'Lainnya').trim() || 'Lainnya')))].sort(); const rows = Object.values(agg).sort((a, b) => (b.periode || '').localeCompare(a.periode || '')); const latest = rows.slice(0, 3).map(g => g.periode); setSalesChartData({ panel: "sp", rows, kinds }); setSalesChartPeriods(latest); setActiveModalData({ type: 'global_sales_chart', data: { nama: searchNama || 'Semua Kasir', title: 'Grafik SP/BA per Jenis' } }); }} className="bg-indigo-500 text-white hover:bg-indigo-600 px-3 py-1.5 rounded-lg font-black text-[9px] uppercase transition shadow-sm">📊 Grafik</button>
                    )}
                    <button onClick={() => exportToExcel(filteredData, `Data_${activePanel}`, activePanel.toUpperCase())} className="bg-[#e20074] text-white hover:bg-pink-700 px-3 py-1.5 rounded-lg font-black text-[9px] uppercase transition shadow-sm">Export Panel ke Excel</button>
                    </div>
                  </div>
                  <div className="overflow-x-auto max-h-[60vh] overflow-y-auto">
                    <table className="w-full text-left text-xs min-w-[500px]">
                      <thead className="bg-white/80 text-[#e20074] font-black border-b sticky top-0 uppercase tracking-wider text-[9px] z-10 backdrop-blur-md">
                        {activePanel === "shortage" && (<tr><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('periode')}>Periode{sortIndicator('periode')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('nama')}>Nama Kasir{sortIndicator('nama')}</th><th className="p-4 text-center cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('frekuensi')}>Frekuensi{sortIndicator('frekuensi')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('totalShort')}>Total Short{sortIndicator('totalShort')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('totalOver')}>Total Over{sortIndicator('totalOver')}</th></tr>)}
                        {activePanel === "ecobag" && (<tr><th className="p-4">Bulan</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('staff_name')}>Nama Kasir{sortIndicator('staff_name')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('bag_la')}>Large{sortIndicator('bag_la')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('bag_me')}>Medium{sortIndicator('bag_me')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('bag_sm')}>Small{sortIndicator('bag_sm')}</th><th className="p-4 text-right font-black cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('total')}>Total{sortIndicator('total')}</th></tr>)}
                        {/* Kolom "Bulan" di Ecobag sengaja tidak diklik: sheet-nya kadang pakai kolom year_month, kadang month, jadi tidak konsisten untuk di-sort */}
                        {activePanel === "member" && (<tr><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('nama')}>Nama Kasir{sortIndicator('nama')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('bulan')}>Bulan{sortIndicator('bulan')}</th><th className="p-4 text-right font-black cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('total')}>Total Member{sortIndicator('total')}</th></tr>)}
                        {activePanel === "sakit" && (<tr><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('nama')}>Nama{sortIndicator('nama')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('tgl_tidak_masuk')}>Mulai Absen{sortIndicator('tgl_tidak_masuk')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('tgl_mulai_masuk')}>Masuk Kembali{sortIndicator('tgl_mulai_masuk')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('bulan')}>Bulan{sortIndicator('bulan')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('keterangan')}>Keterangan{sortIndicator('keterangan')}</th><th className="p-4">Diagnosa Dokter</th></tr>)}
                        {activePanel === "sales" && (<tr><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('nama')}>Nama Kasir{sortIndicator('nama')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('periode')}>Periode{sortIndicator('periode')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('totalMemberSales')}>Sales Member{sortIndicator('totalMemberSales')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('totalHourlySales')}>Sales Hourly{sortIndicator('totalHourlySales')}</th><th className="p-4 text-center cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('totalCount')}>Transaksi{sortIndicator('totalCount')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('avgTransaction')}>Rata-rata/Tx{sortIndicator('avgTransaction')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('selisih')}>Selisih{sortIndicator('selisih')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('ratio')}>% Member{sortIndicator('ratio')}</th></tr>)}
                        {activePanel === "sp" && (<tr><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('tanggal')}>Tanggal{sortIndicator('tanggal')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('nama')}>Nama Karyawan{sortIndicator('nama')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('surat_pernyataan')}>Jenis Surat{sortIndicator('surat_pernyataan')}</th><th className="p-4">Kasus / Pelanggaran</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('bulan')}>Bulan{sortIndicator('bulan')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('pic_under')}>PIC Under{sortIndicator('pic_under')}</th></tr>)}
                        {activePanel === "pwp" && (<tr><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('nama')}>Nama Kasir{sortIndicator('nama')}</th><th className="p-4 cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('periode')}>Periode{sortIndicator('periode')}</th><th className="p-4 text-right cursor-pointer select-none hover:text-pink-800" onClick={() => handleSort('totalQty')}>Total Qty{sortIndicator('totalQty')}</th></tr>)}
 
                      </thead>
                      <tbody className="divide-y divide-gray-100 text-gray-700 font-medium">
                        
                        {activePanel === "shortage" && sortedData.map((r, i) => (
                          <tr key={i} onClick={() => setActiveModalData({ type: 'global_shortage', data: r })} className="hover:bg-pink-50/50 transition-colors cursor-pointer group">
                            <td className="p-4 font-bold">{r.periode}</td>
                            <td className="p-4 font-black group-hover:text-[#e20074] transition-colors">{r.nama}</td>
                            <td className="p-4 text-center"><span className="bg-gray-100 px-2.5 py-1 rounded-md text-[10px] font-bold">{r.frekuensi}x</span></td>
                            <td className="p-4 text-right text-red-600 font-black text-sm">{r.totalShort === 0 ? '-' : r.totalShort.toLocaleString("id-ID")}</td>
                            <td className="p-4 text-right text-green-600 font-black text-sm">{r.totalOver === 0 ? '-' : '+' + r.totalOver.toLocaleString("id-ID")}</td>
                          </tr>
                        ))}

                                                {activePanel === "sales" && sortedData.map((r, i) => (
  <tr key={i} onClick={() => setActiveModalData({ type: 'global_sales', data: r })} className="hover:bg-indigo-50/50 transition-colors cursor-pointer group">
    <td className="p-4 font-black group-hover:text-[#e20074] transition-colors">{r.nama}</td>
    <td className="p-4 font-bold">{r.periode}</td>
    <td className="p-4 text-right text-pink-600 font-bold">{r.totalMemberSales.toLocaleString("id-ID")}</td>
    <td className="p-4 text-right text-indigo-600 font-bold">{r.totalHourlySales.toLocaleString("id-ID")}</td>
    <td className="p-4 text-center font-bold text-gray-500">{(r.totalCount || 0).toLocaleString("id-ID")}</td>
    <td className="p-4 text-right font-bold text-green-600">{(r.avgTransaction || 0).toLocaleString("id-ID")}</td>
    <td className="p-4 text-right text-orange-600 font-bold">{r.selisih.toLocaleString("id-ID")}</td>
    <td className="p-4 text-right font-black text-purple-600">{r.ratio}%</td>
  </tr>
))}
{activePanel === "ecobag" && sortedData.map((r, i) => (<tr key={i} className="hover:bg-pink-50/50 transition-colors">
<td className="p-4 font-bold">{r.year_month || r.month}</td><td className="p-4 font-black">{resolveNama(r.staff_name)}</td><td className="p-4 text-right text-red-500 font-bold">{r.bag_la}</td><td className="p-4 text-right text-orange-500 font-bold">{r.bag_me}</td><td className="p-4 text-right text-blue-500 font-bold">{r.bag_sm}</td><td className="p-4 text-right text-[#e20074] font-black">{r.total} Pcs</td></tr>))}
                        {activePanel === "member" && sortedData.map((r, i) => (<tr key={i} onClick={() => { const det = rawMember.filter(x => normName(x.nama) === normName(r.nama) && x.bulan === r.bulan); const details = det.map(x => ({ tgl: x.tanggal, qty: x.qty })); setActiveModalData({ type: 'global_member', data: { nama: r.nama, bulan: r.bulan, totalPerBulan: r.total, details } }); }} className="hover:bg-pink-50/50 transition-colors cursor-pointer"><td className="p-4 font-black">{r.nama}</td><td className="p-4 font-bold">{r.bulan}</td><td className="p-4 text-right font-black text-lg text-[#e20074]">{r.total}</td></tr>))}
                        {activePanel === "sakit" && sortedData.map((r, i) => (<tr key={i} className="hover:bg-pink-50/50 transition-colors"><td className="p-4 font-black">{resolveNama(r.nama)}</td><td className="p-4 font-bold">{r.tgl_tidak_masuk}</td><td className="p-4 font-bold">{r.tgl_mulai_masuk}</td><td className="p-4 text-gray-400 font-bold">{r.bulan}</td><td className="p-4"><span className="bg-blue-50 text-blue-600 font-black px-2.5 py-1 rounded-md text-[9px] uppercase">{r.keterangan}</span></td><td className="p-4 font-bold text-gray-600">{r.reason_diagnosa} <p className="text-[10px] italic font-normal text-gray-400 mt-0.5">{r.alamat_klinik}</p></td></tr>))}
                        {activePanel === "sp" && sortedData.map((r, i) => (<tr key={i} className="hover:bg-pink-50/50 transition-colors"><td className="p-4 font-bold">{r.tanggal}</td><td className="p-4 font-black">{resolveNama(r.nama)}</td><td className="p-4"><span className="bg-orange-50 text-orange-600 font-black px-2.5 py-1 rounded-md text-[9px] uppercase">{r.surat_pernyataan}</span></td><td className="p-4"><p className="font-bold text-gray-800">{r.jenis_pelanggaran}</p><p className="text-[10px] text-gray-500 font-medium mt-0.5">{r.remarks}</p></td><td className="p-4 text-gray-400 font-bold">{r.bulan}</td><td className="p-4 text-gray-500 font-black">{r.pic_under}</td></tr>))}
                        {activePanel === "pwp" && sortedData.map((r, i) => (
                          <tr key={i} onClick={() => setActiveModalData({ type: 'global_pwp', data: r })} className="hover:bg-teal-50/50 transition-colors cursor-pointer group">
                            <td className="p-4 font-black group-hover:text-teal-600 transition-colors">{r.nama}</td>
                            <td className="p-4 font-bold">{r.periode}</td>
                            <td className="p-4 text-right font-black text-teal-600 text-lg">{r.totalQty}</td>
                          </tr>
                        ))}
                        {filteredData.length === 0 && (<tr><td colSpan="10" className="p-10 text-center text-gray-400 font-bold">Belum ada data terfilter yang cocok di Supabase.</td></tr>)}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}

            {activePanel === "audit" && !selectedKaryawan && (
              <div className="space-y-6 anim-slide-up">
                <div className="glass-card p-8 rounded-[2.5rem] shadow-xl text-center space-y-4">
                  <div className="w-20 h-20 bg-pink-50 text-[#e20074] rounded-3xl mx-auto flex items-center justify-center text-4xl shadow-inner">
                    🩺
                  </div>
                  <h3 className="text-xl font-black text-gray-800">Modul Audit Clinic & Form Penilaian Kasir</h3>
                  <p className="text-xs text-gray-500 max-w-md mx-auto leading-relaxed">
                    Form penilaian performa kasir (HQ Audit dan Assessment Kompetensi: Professional Manners, SSM Produk, Delsusbak Produk).
                  </p>
                  <div className="pt-2">
                    <a
                      href="/pic?section=audit"
                      className="inline-flex items-center gap-2 bg-[#e20074] hover:bg-pink-700 text-white font-black text-xs uppercase px-6 py-3.5 rounded-2xl shadow-lg shadow-pink-500/30 transition-all hover:-translate-y-0.5"
                    >
                      <span>Buka Form Audit Clinic</span>
                      <span>→</span>
                    </a>
                  </div>
                </div>
              </div>
            )}

            {activePanel === "emp_detail" && selectedKaryawan && (
              <div className="space-y-6 anim-pop-in">
                <div className="flex flex-wrap gap-2 glass-card p-3 rounded-2xl shadow-sm">
                {[{ id: "shortage", label: "📊 Shortage", count: empStats.shortage }, { id: "ecobag", label: "🛍️ Ecobag", count: empStats.ecobag }, { id: "member", label: "💳 Member", count: empStats.member }, { id: "sales", label: "💰 Sales Ratio", count: (empStats.salesRatio !== null && empStats.salesRatio !== undefined) ? empStats.salesRatio + '%' : '-' }, { id: "pwp", label: "🎯 PWP Kasir", count: empStats.pwp }, { id: "sp", label: "📄 SP/BA", count: empStats.sp }, { id: "sakit", label: "🏥 Sakit", count: empStats.sakit }].map(tab => (                    <button key={tab.id} onClick={() => setEmpMenu(tab.id)} className={`px-4 py-2.5 rounded-xl font-bold text-xs uppercase tracking-wider transition-all flex items-center gap-2 ${empMenu === tab.id ? "bg-[#e20074] text-white shadow-md shadow-pink-500/30 anim-pop-in" : "bg-white/50 text-gray-500 hover:bg-pink-50"}`}>{tab.label} <span className={`text-[10px] px-2 py-0.5 rounded-full ${empMenu === tab.id ? "bg-white/20 text-white" : "bg-gray-200 text-gray-600"}`}>{tab.count}</span></button>
                  ))}
                </div>

                {["shortage", "member", "ecobag", "sp", "sakit", "pwp"].includes(empMenu) && ( <div className="glass-card p-6 rounded-[2rem] shadow-sm"><div className="h-64 relative w-full"><canvas id="individualChartCanvas"></canvas></div></div> )}

                {empMenu === "sales" && (
                  <div className="flex justify-end">
                    <button onClick={() => { const latest = [...empHistory.sales].sort((a, b) => (b.bulan || '').localeCompare(a.bulan || '')).slice(0, 3).map(h => h.bulan); setSalesChartData(null); setSalesChartPeriods(latest); setActiveModalData({ type: 'global_sales_chart', data: { nama: selectedKaryawan?.nama || '' } }); }} className="px-4 py-2.5 rounded-xl font-bold text-xs uppercase tracking-wider bg-indigo-500 text-white shadow-md hover:bg-indigo-600 transition-all active:scale-95">📊 Grafik</button>
                  </div>
                )}

                <div className="glass-card rounded-[2rem] shadow-xl overflow-hidden">
                  <div className="overflow-x-auto max-h-[50vh] overflow-y-auto">
                    <table className="w-full text-left text-xs min-w-[400px]">
                      <thead className="bg-white/80 text-[#e20074] font-black border-b uppercase tracking-wider text-[9px] sticky top-0 z-10 backdrop-blur-md">
                        {empMenu === "shortage" && (<tr><th className="p-4">Bulan</th><th className="p-4 text-center">Freq</th><th className="p-4 text-right">Short Minus</th><th className="p-4 text-right">Over Plus</th></tr>)}
                        {empMenu === "member" && (<tr><th className="p-4">Bulan</th><th className="p-4 text-right">Total Akumulasi</th></tr>)}
                        {empMenu === "ecobag" && (<tr><th className="p-4">Bulan</th><th className="p-4 text-right">Size L</th><th className="p-4 text-right">Size M</th><th className="p-4 text-right">Size S</th><th className="p-4 text-right">Total</th></tr>)}
                        {empMenu === "sales" && (<tr><th className="p-4">Periode</th><th className="p-4 text-right">Sales Member</th><th className="p-4 text-right">Sales Hourly</th><th className="p-4 text-center">Transaksi</th><th className="p-4 text-right">Rata-rata/Tx</th><th className="p-4 text-right">Selisih</th><th className="p-4 text-right">% Member</th></tr>)}
                        {empMenu === "sakit" && (<tr><th className="p-4 w-24">Bulan</th><th className="p-4">Detail Absen Sakit Karyawan</th></tr>)}
                        {empMenu === "sp" && (<tr><th className="p-4 w-24">Bulan</th><th className="p-4">Riwayat Pelanggaran & Kasus</th></tr>)}
                        {empMenu === "pwp" && (<tr><th className="p-4">Periode</th><th className="p-4 text-right">Total Qty</th></tr>)}
                      </thead>
                      <tbody className="divide-y divide-gray-100 text-gray-700 font-medium">
                        {empMenu === "shortage" && empHistory.shortage.map((h, i) => (<tr key={i} onClick={() => setActiveModalData({ type: 'global_shortage', data: { ...h, periode: h.bulan, nama: selectedKaryawan?.nama || '', details: (h.details || []).map(d => ({ ...d, tanggal: d.tgl || d.tanggal })) } })} className="hover:bg-red-50/40 transition-colors cursor-pointer"><td className="p-4 font-black"><button type="button" className="text-[#e20074] hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#e20074]" aria-label={`Lihat detail shortage ${h.bulan}`}>{h.bulan}</button></td><td className="p-4 text-center text-gray-400 font-bold bg-gray-50/50">{h.frekuensi}x</td><td className="p-4 text-right text-red-600 font-black text-sm">{h.totalShort.toLocaleString("id-ID")}</td><td className="p-4 text-right text-green-600 font-black text-sm">+{h.totalOver.toLocaleString("id-ID")}</td></tr>))}
                        {empMenu === "member" && empHistory.member.map((h, i) => (<tr key={i} onClick={() => setActiveModalData({ type: 'global_member', data: { ...h, nama: selectedKaryawan?.nama || '' } })} className="hover:bg-pink-50/40 transition-colors cursor-pointer"><td className="p-4 font-black">{h.bulan}</td><td className="p-4 text-right text-[#e20074] font-black text-lg">{h.totalPerBulan} <span className="text-[10px] text-gray-500">Member</span></td></tr>))}
                        {empMenu === "ecobag" && empHistory.ecobag.map((h, i) => (<tr key={i} className="hover:bg-pink-50/40 transition-colors"><td className="p-4 font-black">{h.bulan}</td><td className="p-4 text-right text-red-500 font-bold">{h.la}</td><td className="p-4 text-right text-orange-500 font-bold">{h.me}</td><td className="p-4 text-right text-blue-500 font-bold">{h.sm}</td><td className="p-4 text-right text-[#e20074] font-black text-sm">{h.totalPerBulan} Pcs</td></tr>))}
                        {empMenu === "sales" && empHistory.sales.map((h, i) => (<tr key={i} onClick={() => setActiveModalData({ type: 'global_sales', data: { ...h, periode: h.bulan, nama: selectedKaryawan?.nama || '' } })} className="hover:bg-indigo-50/40 transition-colors cursor-pointer"><td className="p-4 font-black">{h.bulan}</td><td className="p-4 text-right text-pink-600 font-bold">{h.totalMemberSales.toLocaleString("id-ID")}</td><td className="p-4 text-right text-indigo-600 font-bold">{h.totalHourlySales.toLocaleString("id-ID")}</td><td className="p-4 text-center font-bold text-gray-500">{(h.totalCount || 0).toLocaleString("id-ID")}</td><td className="p-4 text-right font-bold text-green-600">{(h.avgTransaction || 0).toLocaleString("id-ID")}</td><td className="p-4 text-right text-orange-600 font-bold">{h.selisih.toLocaleString("id-ID")}</td><td className="p-4 text-right font-black text-purple-600">{h.ratio}%</td></tr>))}
                        {empMenu === "pwp" && empHistory.pwp.map((h, i) => (<tr key={i} onClick={() => setActiveModalData({ type: 'global_pwp', data: { periode: h.bulan, nama: selectedKaryawan?.nama || '', totalQty: h.totalPerBulan, details: h.details } })} className="hover:bg-teal-50/40 transition-colors cursor-pointer"><td className="p-4 font-black">{h.bulan}</td><td className="p-4 text-right font-black text-teal-600 text-lg">{h.totalPerBulan} <span className="text-[10px] text-gray-500">Pcs</span></td></tr>))}
                        {empMenu === "sakit" && empHistory.sakit.map((h, i) => ( <tr key={i}><td className="p-4 font-black border-r bg-white/40">{h.bulan}</td><td className="p-4 space-y-3 bg-white/20">{h.details.map((det, idx) => ( <div key={idx} className="p-4 border border-blue-100 rounded-2xl bg-white shadow-sm flex flex-col gap-1.5 border-l-[5px] border-l-blue-500 hover:shadow-md transition-shadow"><div className="flex justify-between font-bold text-gray-800 bg-gray-50 px-3 py-2 rounded-lg text-[10px]"><span>Libur: <span className="text-blue-600">{det.tglTidakMasuk}</span></span> <span>Masuk: <span className="text-green-600">{det.tglMulaiMasuk}</span></span></div><div><span className="text-[9px] bg-blue-100 text-blue-800 font-black px-2.5 py-1 rounded-md uppercase tracking-wider">{det.keterangan}</span></div><p className="text-gray-700 mt-1"><span className="font-bold text-gray-900">Diagnosa:</span> {det.diagnosa}</p><p className="text-[10px] text-gray-400 italic font-bold border-t pt-1 border-dashed mt-1">Klinik: {det.klinik}</p></div> ))}</td></tr> ))}
                        {empMenu === "sp" && empHistory.sp.map((h, i) => ( <tr key={i}><td className="p-4 font-black border-r bg-white/40">{h.bulan}</td><td className="p-4 space-y-3 bg-white/20">{h.details.map((det, idx) => ( <div key={idx} className="p-4 border border-orange-100 rounded-2xl bg-white shadow-sm flex flex-col gap-1.5 border-l-[5px] border-l-orange-500 hover:shadow-md transition-shadow"><div className="flex justify-between items-center font-bold text-gray-800 border-b pb-2"><span className="text-[11px]">{det.tanggal}</span> <span className="text-[9px] bg-orange-100 text-orange-800 font-black px-2.5 py-1 rounded-md uppercase tracking-wider">{det.surat}</span></div><p className="text-gray-700 mt-1"><span className="font-bold text-gray-900 block text-[9px] uppercase text-gray-400">Pelanggaran:</span> {det.jenis}</p><p className="text-gray-700 bg-gray-50 p-2.5 rounded-lg border"><span className="font-bold text-gray-900 block text-[9px] uppercase text-gray-400 mb-0.5">Remarks</span> {det.remarks}</p><p className="text-[9px] font-black text-gray-500 uppercase tracking-wider mt-1 flex items-center gap-1.5"><span className="w-3 h-3 bg-orange-100 rounded-full inline-block"></span> PIC Under: {det.under}</p></div> ))}</td></tr> ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </main>

{activeModalData?.type === 'global_pwp' && (
  <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-6">
    <div className="bg-white w-full max-w-md rounded-[2.5rem] overflow-hidden shadow-2xl anim-pop-in">
      <div className="bg-gradient-to-r from-teal-500 to-emerald-500 p-6 text-white flex justify-between items-center">
        <h3 className="font-black text-sm uppercase tracking-wider">Detail PWP Kasir {activeModalData.data.periode}</h3>
        <button onClick={() => setActiveModalData(null)} className="p-1.5 bg-white/20 rounded-xl hover:bg-white/30 transition-colors active:scale-90">✕</button>
      </div>
      <div className="p-4 bg-gray-50 border-b text-center text-xs font-black text-gray-800 uppercase tracking-widest">
        {activeModalData.data.nama}
      </div>
      <div className="p-5 max-h-[50vh] overflow-y-auto space-y-3 bg-gray-50/50">
        {activeModalData.data.details.map((det, i) => (
          <div key={i} className="p-4 border border-gray-100 rounded-2xl bg-white shadow-sm text-[11px] hover:shadow-md transition-shadow">
            <div className="flex justify-between items-center mb-1">
              <span className="font-bold text-gray-600">{det.tanggal}</span>
              <span className="font-black text-teal-600 bg-teal-50 px-2.5 py-1 rounded-lg">{det.qty}x</span>
            </div>
            <p className="text-gray-800 font-semibold">{det.produk}</p>
            <p className="text-[9px] text-gray-400">SKU: {det.sku}</p>
          </div>
        ))}
      </div>
      <div className="p-5 bg-white text-center font-black text-teal-600 border-t text-lg shadow-[0_-10px_20px_rgba(0,0,0,0.02)]">TOTAL: {activeModalData.data.totalQty} Pcs</div>
    </div>
  </div>
)}

      {/* ========================================================= */}
      {/* MODAL POP-UP GLOBAL MEMBER PER DAY                        */}
      {/* ========================================================= */}
      {activeModalData?.type === 'global_member' && (
  <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-6">
    <div className="bg-white w-full max-w-md rounded-[2.5rem] overflow-hidden shadow-2xl anim-pop-in">
      <div className="bg-gradient-to-r from-[#e20074] to-[#ff1a8c] p-6 text-white flex justify-between items-center">
        <h3 className="font-black text-sm uppercase tracking-wider">Detail Member {activeModalData.data.bulan}</h3>
        <button onClick={() => setActiveModalData(null)} className="p-1.5 bg-white/20 rounded-xl hover:bg-white/30 transition-colors active:scale-90">✕</button>
      </div>
      <div className="p-4 bg-gray-50 border-b text-center text-xs font-black text-gray-800 uppercase tracking-widest">
        {activeModalData.data.nama}
      </div>
      <div className="p-5 max-h-[50vh] overflow-y-auto space-y-3 bg-gray-50/50">
        {activeModalData.data.details.map((det, i) => (
          <div key={i} className="p-4 border border-pink-100 rounded-2xl bg-white shadow-sm text-[11px] space-y-1 border-l-[5px] border-l-[#e20074] hover:shadow-md transition-shadow">
            <div className="flex justify-between font-bold text-gray-800 border-b pb-2">
              <span>{det.tgl}</span>
              <span className="bg-pink-50 text-[#e20074] px-2.5 py-1 rounded-lg font-black">{det.qty} Member</span>
            </div>
          </div>
        ))}
      </div>
      <div className="p-5 bg-white text-center font-black text-[#e20074] border-t text-lg shadow-[0_-10px_20px_rgba(0,0,0,0.02)]">
        TOTAL: {activeModalData.data.totalPerBulan} Member
      </div>
    </div>
  </div>
)}

      {/* ========================================================= */}
      {/* MODAL POP-UP GLOBAL SHORTAGE                              */}
      {/* ========================================================= */}
      {activeModalData?.type === 'global_sales' && (
  <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-6">
    <div className="bg-white w-full max-w-md rounded-[2.5rem] overflow-hidden shadow-2xl anim-pop-in">
      <div className="bg-gradient-to-r from-indigo-500 to-purple-500 p-6 text-white flex justify-between items-center">
        <h3 className="font-black text-sm uppercase tracking-wider">Detail Sales {activeModalData.data.periode}</h3>
        <button onClick={() => setActiveModalData(null)} className="p-1.5 bg-white/20 rounded-xl hover:bg-white/30 transition-colors active:scale-90">✕</button>
      </div>
      <div className="p-4 bg-gray-50 border-b text-center text-xs font-black text-gray-800 uppercase tracking-widest">
        {activeModalData.data.nama}
      </div>
      <div className="p-4 bg-gray-50 border-b grid grid-cols-2 gap-2">
        <div className="bg-pink-50 p-3 rounded-2xl text-center border border-pink-100"><p className="text-[9px] text-pink-500 font-extrabold uppercase">Sales Member</p><p className="font-black text-sm text-pink-600 mt-1">{activeModalData.data.totalMemberSales.toLocaleString('id-ID')}</p></div>
        <div className="bg-indigo-50 p-3 rounded-2xl text-center border border-indigo-100"><p className="text-[9px] text-indigo-500 font-extrabold uppercase">Sales Hourly</p><p className="font-black text-sm text-indigo-600 mt-1">{activeModalData.data.totalHourlySales.toLocaleString('id-ID')}</p></div>
        <div className="bg-orange-50 p-3 rounded-2xl text-center border border-orange-100"><p className="text-[9px] text-orange-500 font-extrabold uppercase">Selisih</p><p className="font-black text-sm text-orange-600 mt-1">{activeModalData.data.selisih.toLocaleString('id-ID')}</p></div>
        <div className="bg-green-50 p-3 rounded-2xl text-center border border-green-100"><p className="text-[9px] text-green-500 font-extrabold uppercase">Rata-rata/Tx</p><p className="font-black text-sm text-green-600 mt-1">{(activeModalData.data.avgTransaction || 0).toLocaleString('id-ID')}</p></div>
        <div className="bg-purple-50 p-3 rounded-2xl text-center border border-purple-100"><p className="text-[9px] text-purple-500 font-extrabold uppercase">% Member</p><p className="font-black text-sm text-purple-600 mt-1">{activeModalData.data.ratio}%</p></div>
      </div>
      <div className="p-5 max-h-[50vh] overflow-y-auto space-y-3 bg-gray-50/50">
        {activeModalData.data.details.map((det, i) => {
          const detRatio = det.hourlySales > 0 ? Math.round((det.memberSales / det.hourlySales) * 1000) / 10 : 0;
          return (
          <div key={i} className="p-4 border border-gray-200 rounded-2xl bg-white shadow-sm text-[11px] space-y-1 border-l-[5px] border-l-indigo-400 hover:shadow-md transition-shadow">
            <div className="flex justify-between font-bold text-gray-800 border-b pb-2"><span>{det.tanggal}</span><span className="bg-gray-100 px-2 py-0.5 rounded text-[9px] uppercase tracking-wide">POS: {det.pos || '-'} · {det.count}x Transaksi</span></div>
             <div className="flex justify-between pt-1"><span className="text-gray-500 font-bold uppercase tracking-wider text-[9px]">Member:</span><span className="font-black text-pink-600">{det.memberSales.toLocaleString('id-ID')}</span></div>
             <div className="flex justify-between"><span className="text-gray-500 font-bold uppercase tracking-wider text-[9px]">Hourly:</span><span className="font-black text-indigo-600">{det.hourlySales.toLocaleString('id-ID')}</span></div>
             <div className="flex justify-between"><span className="text-gray-500 font-bold uppercase tracking-wider text-[9px]">Rata-rata/Tx:</span><span className="font-black text-green-600">{(det.avgTransaction || 0).toLocaleString('id-ID')}</span></div>
            <div className="flex justify-between border-t pt-1.5 mt-1"><span className="text-gray-500 font-bold uppercase tracking-wider text-[9px]">% Kontribusi Member:</span><span className="font-black text-purple-600">{detRatio}%</span></div>
          </div>
          );
        })}
      </div>
    </div>
  </div>
)}

      {activeModalData?.type === 'global_sales_chart' && (
  <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-6">
    <div className="bg-white w-full max-w-2xl rounded-[2.5rem] overflow-hidden shadow-2xl anim-pop-in">
      <div className="bg-gradient-to-r from-indigo-500 to-purple-500 p-6 text-white flex justify-between items-center">
        <h3 className="font-black text-sm uppercase tracking-wider">{activeModalData.data.title || 'Grafik Sales Ratio'}</h3>
        <button onClick={() => setActiveModalData(null)} className="p-1.5 bg-white/20 rounded-xl hover:bg-white/30 transition-colors active:scale-90">✕</button>
      </div>
      <div className="p-4 bg-gray-50 border-b text-center text-xs font-black text-gray-800 uppercase tracking-widest">
        {activeModalData.data.nama}
      </div>
      <div className="p-4 bg-white border-b flex flex-wrap gap-2 justify-center">
        {((salesChartData?.rows) || empHistory.sales.map(h => ({ periode: h.bulan }))).slice().sort((a, b) => (b.periode || '').localeCompare(a.periode || '')).map(h => (
          <label key={h.periode} className={`flex items-center gap-2 px-3 py-2 rounded-xl text-[11px] font-bold cursor-pointer border transition-all ${salesChartPeriods.includes(h.periode) ? "bg-indigo-50 border-indigo-300 text-indigo-700" : "bg-gray-50 border-gray-200 text-gray-500"}`}>
            <input type="checkbox" checked={salesChartPeriods.includes(h.periode)} onChange={() => setSalesChartPeriods(prev => prev.includes(h.periode) ? prev.filter(p => p !== h.periode) : [...prev, h.periode])} className="accent-indigo-500" />
            {h.periode}
          </label>
        ))}
      </div>
      <div className="p-5 bg-gray-50/50">
        {salesChartPeriods.length === 0 ? (
          <p className="p-8 text-center text-gray-400 font-bold text-xs">Pilih minimal 1 periode untuk melihat grafik.</p>
        ) : (
          <div className="h-64 relative w-full bg-white rounded-2xl border border-gray-100 p-3"><canvas id="salesChartCanvas"></canvas></div>
        )}
      </div>
    </div>
  </div>
)}

      {activeModalData?.type === 'global_shortage' && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-6">
          <div className="bg-white w-full max-w-md rounded-[2.5rem] overflow-hidden shadow-2xl anim-pop-in">
            <div className="bg-gradient-to-r from-[#e20074] to-[#ff1a8c] p-6 text-white flex justify-between items-center">
              <h3 className="font-black text-sm uppercase tracking-wider">Detail Shortage {activeModalData.data.periode}</h3>
              <button onClick={() => setActiveModalData(null)} className="p-1.5 bg-white/20 rounded-xl hover:bg-white/30 transition-colors active:scale-90">✕</button>
            </div>
            <div className="p-4 bg-gray-50 border-b text-center text-xs font-black text-gray-800 uppercase tracking-widest">
              {activeModalData.data.nama}
            </div>
            <div className="p-5 max-h-[50vh] overflow-y-auto space-y-3 bg-gray-50/50">
              {activeModalData.data.details.map((det, i) => (
                <div key={i} className="p-4 border border-gray-200 rounded-2xl bg-white shadow-sm text-[11px] space-y-2 border-l-[5px] border-l-gray-400 hover:shadow-md transition-shadow">
                  <div className="flex justify-between font-bold text-gray-800 border-b pb-2">
                    <span>{det.tanggal}</span>
                    <span className="bg-gray-100 px-2 py-0.5 rounded text-[9px] uppercase tracking-wide">POS: {det.pos} · Shift {det.shift}</span>
                  </div>
                  <div className="flex justify-between pt-1">
                    <span className="text-gray-500 font-bold uppercase tracking-wider text-[9px]">Nominal:</span>
                    <span className={`font-black ${det.nominal < 0 ? 'text-red-600' : det.nominal > 0 ? 'text-green-600' : 'text-gray-400'}`}>{det.nominal !== 0 ? det.nominal.toLocaleString('id-ID') : '-'}</span>
                  </div>
                </div>
              ))}
            </div>
            <div className="p-5 bg-white border-t flex justify-between text-sm shadow-[0_-10px_20px_rgba(0,0,0,0.02)]">
              <span className="font-black text-red-600">Short: {activeModalData.data.totalShort.toLocaleString('id-ID')}</span>
              <span className="font-black text-green-600">Over: +{activeModalData.data.totalOver.toLocaleString('id-ID')}</span>
            </div>
          </div>
        </div>
      )}

      {aiOpen && (
        <div className="fixed bottom-6 right-6 w-80 bg-white rounded-3xl shadow-2xl z-[9999] flex flex-col overflow-hidden border border-indigo-100 anim-pop-in">
          <div className="bg-indigo-600 p-4 text-white font-black text-xs uppercase flex justify-between items-center">
            <span>AI Agent Assistant</span>
            <div className="flex gap-2">
              {aiChat.length > 0 && <button onClick={() => { setAiChat([]); try { localStorage.removeItem("ccm_ai_chat"); } catch {} }} title="Hapus riwayat" className="opacity-80 hover:opacity-100">🗑</button>}
              <button onClick={() => setAiOpen(false)}>✕</button>
            </div>
          </div>
          <div className="p-4 h-64 overflow-y-auto space-y-3 bg-gray-50 text-xs text-gray-800 font-medium">
            {aiChat.length === 0 && (
              <div className="space-y-2">
                <p className="text-gray-400 text-center py-4">Halo! Ada yang bisa saya bantu terkait data supervisor?</p>
                {["Siapa shortage tertinggi?", "Siapa yang terbaik bulan ini?", "Rasio member bulan ini?", "Bagaimana tren sales?"].map(q => (
                  <button key={q} onClick={() => { setAiQuery(q); }} className="block w-full text-left bg-white border border-indigo-100 rounded-xl px-3 py-2 text-indigo-700 hover:bg-indigo-50">💡 {q}</button>
                ))}
              </div>
            )}
            {aiChat.map((m, i) => <div key={i} className={`p-2.5 rounded-2xl ${m.role === 'user' ? 'bg-indigo-600 text-white ml-auto max-w-[85%]' : 'bg-white text-gray-800 mr-auto max-w-[85%] border shadow-sm'}`}>{m.text}</div>)}
            {aiLoading && <div className="bg-white text-gray-400 mr-auto rounded-2xl border shadow-sm p-2.5 animate-pulse">{aiAgentMode ? "🔍 AI sedang mencari data…" : "Mengetik…"}</div>}
          </div>
          <form onSubmit={askAiAssistant} className="p-2 border-t flex gap-1 bg-white">
            <input value={aiQuery} onChange={(e) => setAiQuery(e.target.value)} className="flex-1 p-2.5 bg-gray-100 rounded-xl outline-none text-xs text-gray-800" placeholder="Tanya sesuatu..." maxLength={500} />
            <button type="submit" disabled={aiLoading} className="bg-indigo-600 text-white px-4 rounded-xl text-xs font-bold">{aiLoading ? '...' : 'Kirim'}</button>
          </form>
        </div>
      )}
    </div>
  );
}

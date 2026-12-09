/* 복약 트래커 — Vanilla JS, localStorage 전용 */
(function () {
  'use strict';

  // 화면에 표시할 버전 — sw.js의 CACHE_NAME과 같이 올릴 것
  var APP_VERSION = 'v126';

  /* ===== 확대(줌) 차단 — 더블탭 + 핀치(iOS 포함) ===== */
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(function (ev) {
    document.addEventListener(ev, function (e) { e.preventDefault(); }, { passive: false });
  });
  document.addEventListener('touchmove', function (e) {
    if (e.touches && e.touches.length > 1) e.preventDefault();
  }, { passive: false });

  /* ===== 저장소 (localStorage 불가 환경은 메모리로 폴백) ===== */
  // 이 기기에서만 의미가 있는 설정 — 백업 대상도 아니고, 바뀌어도 클라우드 업로드를 부르지 않음
  var LOCAL_ONLY = [
    'mt.cloudKey', 'mt.cloudOn', 'mt.cloudAt', 'mt.dataAt',
    'mt.notifOn', 'mt.notifMeds', 'mt.pushSub', 'mt.pushAt'
  ];
  // 값이 바뀌면 서버에 예약된 알림을 다시 계산해야 하는 항목
  var ALARM_KEYS = ['mt.meds', 'mt.doses', 'mt.notifOn', 'mt.notifMeds'];
  var memStore = {};
  var storage = {
    get: function (key, fallback) {
      try {
        var raw = localStorage.getItem(key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch (e) {
        return key in memStore ? memStore[key] : fallback;
      }
    },
    set: function (key, val) {
      memStore[key] = val;
      try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* 메모리만 사용 */ }
      // 데이터가 바뀌면 변경 시각을 남기고 클라우드 백업 예약 (기기 전용 설정값은 제외)
      if (LOCAL_ONLY.indexOf(key) < 0) {
        try { localStorage.setItem('mt.dataAt', JSON.stringify(Date.now())); } catch (e) {}
        memStore['mt.dataAt'] = Date.now();
        if (typeof scheduleCloudPush === 'function') scheduleCloudPush();
      }
      // 약·복용기록·알림 설정이 바뀌면 예약된 알림도 다시 맞춤
      if (ALARM_KEYS.indexOf(key) >= 0 && typeof scheduleAlarmSync === 'function') scheduleAlarmSync();
    },
    has: function (key) {
      try { return localStorage.getItem(key) !== null; } catch (e) { return key in memStore; }
    }
  };

  var KEY = {
    meds: 'mt.meds',          // [{id, name, unit, type, intervalHours, maxPerDay}] — 홈에서 트래킹 중인 약
    favorites: 'mt.favorites',// [{id, name, unit, type, intervalHours, maxPerDay}] — 자주 찾는 약(홈 추가 시 후보). 홈엔 안 뜸
    doses: 'mt.doses',        // [{id, medId, ts}]
    period: 'mt.period',      // ['YYYY-MM-DD', ...] 생리로 표시한 날
    spotting: 'mt.spotting',  // ['YYYY-MM-DD', ...] 부정출혈로 표시한 날 (예측 계산엔 미포함)
    periodOn: 'mt.periodOn',  // 생리주기 기능 사용 여부 (기본 꺼짐, 설정에서 켬)
    cycleLen: 'mt.cycleLen',  // 평균 주기(일) — 기록이 1번뿐일 때 예측에 쓰는 값
    periodLen: 'mt.periodLen',// 생리 기간(일) — 위와 같은 용도
    theme: 'mt.theme',        // 'system' | 'light' | 'dark'
    migr: 'mt.migr',          // 데이터 마이그레이션 버전
    cloudKey: 'mt.cloudKey',  // 복구 코드(UUID) — 이 코드를 아는 기기만 내 백업에 접근
    cloudOn: 'mt.cloudOn',    // 클라우드 자동 백업 사용 여부 (새 기기는 항상 꺼짐으로 시작)
    cloudAt: 'mt.cloudAt',    // 마지막 백업 성공 시각(ms)
    dataAt: 'mt.dataAt',      // 마지막 데이터 변경 시각(ms) — cloudAt보다 최신이면 아직 못 올린 상태
    notifOn: 'mt.notifOn',    // 이 기기에서 복약 알림 사용 여부 (기기별, 백업 안 됨)
    notifMeds: 'mt.notifMeds',// 알림을 켠 약 id 목록
    pushSub: 'mt.pushSub',    // 서버에 등록해둔 푸시 구독 endpoint (재등록 판단용)
    pushAt: 'mt.pushAt'       // 마지막으로 구독을 서버에 올린 시각(ms)
  };

  /* ===== 클라우드 백업 설정 =====
     로컬이 원본이고 클라우드는 사본. 테이블 직접 접근은 RLS로 막혀 있고,
     복구 코드를 아는 경우에만 함수를 통해 읽고 쓸 수 있다. */
  var CLOUD = {
    url: 'https://wjqjebemglkitgrekzzz.supabase.co',
    key: 'sb_publishable_oeP1ttfINWEBwByugOEfMw_-2GtROZz'
  };

  /* ===== 복약 알림(Web Push) =====
     VAPID 공개키. 공개돼도 안전한 값 — 알림을 실제로 보내려면 서버에만 있는 비밀키가 필요하다. */
  var VAPID_PUBLIC = 'BLcQAxK9b6qvp3Pb4iloYxB06MzbH_QZ1tMXYueFVa6jVWzu9EapPWolmCOm8wzWwlprJPgJN0VTOD2DUwLHnB0';

  // 약 type: 'interval' = 간격 트래커(다음 복용 가능 계산) / 'check' = 복용 체크(먹었는지만)

  // 약 선택 목록 겸 기본 등록 약 — 식약처 허가 용법 기준 (선택·등록 후 수정 가능)
  var MED_CATALOG = [
    { name: '타이레놀정 500mg', unit: '정', type: 'interval', intervalHours: 4, maxPerDay: 8 },
    { name: '타이레놀 8시간 이알 서방정 650mg', unit: '정', type: 'interval', intervalHours: 8, maxPerDay: 6 },
    { name: '이지엔6프로 (덱시부프로펜 300mg)', unit: '캡슐', type: 'interval', intervalHours: 6, maxPerDay: 4 },
    { name: '부루펜정 400mg (이부프로펜)', unit: '정', type: 'interval', intervalHours: 4, maxPerDay: 3 },
    { name: '탁센 (나프록센 250mg)', unit: '캡슐', type: 'interval', intervalHours: 6, maxPerDay: 5 },
    { name: '부스코판당의정 10mg', unit: '정', type: 'interval', intervalHours: 4, maxPerDay: 10 },
    { name: '로수바이브정', unit: '정', type: 'check', intervalHours: null, maxPerDay: 1 },
    { name: '본비바정 150mg (월 1회)', unit: '정', type: 'check', intervalHours: null, maxPerDay: 1 },
    { name: '라바로브정', unit: '정', type: 'check', intervalHours: null, maxPerDay: 1 },
    { name: '라바로하이정', unit: '정', type: 'check', intervalHours: null, maxPerDay: 1 }
  ];

  /* ===== 유틸 ===== */
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function uid() {
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function dateKey(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function todayKey() { return dateKey(Date.now()); }
  function keyToDate(key) {
    var p = key.split('-');
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  }
  function addDays(key, n) {
    var d = keyToDate(key);
    d.setDate(d.getDate() + n);
    return dateKey(d.getTime());
  }
  function diffDays(a, b) { // b - a (일)
    return Math.round((keyToDate(b) - keyToDate(a)) / 86400000);
  }
  function fmtTime(ts) {
    // 24시간제 H:MM:SS (한글 오전/오후 없이 글자 폭 축소) — 원형·상태 표기용
    var d = new Date(ts);
    return d.getHours() + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }
  function fmtTimeKo(ts) {
    // 한글 시:분:초 — 복용 내역 기록 표기용
    var d = new Date(ts);
    return d.getHours() + '시 ' + d.getMinutes() + '분 ' + d.getSeconds() + '초';
  }
  function fmtTimeKoMin(ts) {
    // 한글 시:분 (초 생략) — 달력 하루 패널 등 간결 표기용
    var d = new Date(ts);
    return d.getHours() + '시 ' + d.getMinutes() + '분';
  }
  function fmtCountdown(ms) {
    // 남은 시간 H:MM:SS (매초 감소하는 카운트다운)
    var tot = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(tot / 3600);
    var m = Math.floor((tot % 3600) / 60);
    var s = tot % 60;
    return h + ':' + pad2(m) + ':' + pad2(s);
  }
  function fmtDateLong(ts) {
    return new Date(ts).toLocaleDateString('ko-KR', {
      month: 'long', day: 'numeric', weekday: 'long'
    });
  }
  function fmtKeyShort(key) {
    var d = keyToDate(key);
    var label = d.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' });
    if (key === todayKey()) label += ' · 오늘';
    return label;
  }
  function fmtRemain(ms) {
    var totalMin = Math.ceil(ms / 60000);
    if (totalMin < 1) totalMin = 1;
    var h = Math.floor(totalMin / 60);
    var m = totalMin % 60;
    if (h > 0 && m > 0) return h + '시간 ' + m + '분';
    if (h > 0) return h + '시간';
    return m + '분';
  }
  function fmtElapsed(ms) { // 경과 시간(내림) — '지남' 표기용
    var totalMin = Math.floor(ms / 60000);
    if (totalMin < 1) return '방금';
    var h = Math.floor(totalMin / 60);
    var m = totalMin % 60;
    if (h > 0 && m > 0) return h + '시간 ' + m + '분';
    if (h > 0) return h + '시간';
    return m + '분';
  }
  // 초까지 넣으면 time 입력이 '05:00:00 AM'처럼 초 칸까지 보여준다 — 분 단위로만 다룬다
  function timeInputValue(ts) {
    var d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function applyTimeToTs(ts, hms) { // 같은 날짜에 시:분:초 교체
    var p = hms.split(':');
    var d = new Date(ts);
    d.setHours(Number(p[0]), Number(p[1]), p[2] ? Number(p[2]) : 0, 0);
    return d.getTime();
  }
  function combineDateTime(dateStr, hms) { // 'YYYY-MM-DD' + 'HH:MM[:SS]' → ts
    var dp = dateStr.split('-');
    var tp = hms.split(':');
    return new Date(Number(dp[0]), Number(dp[1]) - 1, Number(dp[2]),
      Number(tp[0]), Number(tp[1]), tp[2] ? Number(tp[2]) : 0, 0).getTime();
  }

  /* ===== 데이터 ===== */
  // 첫 실행 시 카탈로그의 약들을 기본 등록 (수정·삭제 가능)
  // 홈에는 직접 등록한 약만 표시 — 자주 쓰는 약 목록은 약 추가 폼에서 선택
  function getMeds() { return storage.get(KEY.meds, []); }
  function saveMeds(meds) { storage.set(KEY.meds, meds); }
  function getFavorites() { return storage.get(KEY.favorites, []); }
  function saveFavorites(f) { storage.set(KEY.favorites, f); }
  // 약 추가 폼 콤보 후보 = 내가 등록한 '자주 찾는 약'(맨 위) + 기본 목록
  function comboList() { return getFavorites().concat(MED_CATALOG); }
  function medById(id) {
    return getMeds().find(function (m) { return m.id === id; }) || null;
  }

  // 기존 저장 데이터 보정
  function migrate() {
    var ver = storage.get(KEY.migr, 0);
    if (ver >= 6) return;
    // v1~2: type 기본값, 이지엔6프로 최대치(허가 용량 1일 4캡슐) 수정
    if (ver < 2 && storage.has(KEY.meds)) {
      var meds = storage.get(KEY.meds, []).map(function (m) {
        var out = {};
        // 나중에 생긴 설정(알림 시각 등)까지 남기려면 먼저 통째로 복사한 뒤 보정한다
        Object.keys(m).forEach(function (k) { out[k] = m[k]; });
        out.type = m.type || 'interval';
        out.intervalHours = m.intervalHours != null ? m.intervalHours : null;
        out.maxPerDay = m.maxPerDay != null ? m.maxPerDay : null;
        if (ver < 1 && m.id === 'preset-ezn6pro' && m.maxPerDay === 6) out.maxPerDay = 4;
        return out;
      });
      storage.set(KEY.meds, meds);
    }
    // v3: 생리 기능 기본값이 꺼짐으로 바뀜 — 이미 기록이 있는 사용자는 켠 상태 유지
    if (!storage.has(KEY.periodOn) && storage.get(KEY.period, []).length) {
      storage.set(KEY.periodOn, true);
    }
    // v4: 라바로브정·라바로하이정 1일 1회 확정 — 비어 있던 최대치 채움
    if (ver < 4 && storage.has(KEY.meds)) {
      storage.set(KEY.meds, storage.get(KEY.meds, []).map(function (m) {
        if ((m.name === '라바로브정' || m.name === '라바로하이정') && m.maxPerDay == null) {
          m.maxPerDay = 1;
        }
        return m;
      }));
    }
    // v5: 자동 등록됐던 기본 약 정리 — 복용 기록이 없는 것만 제거 (홈은 직접 등록한 약만)
    if (ver < 5 && storage.has(KEY.meds)) {
      var doses5 = storage.get(KEY.doses, []);
      storage.set(KEY.meds, storage.get(KEY.meds, []).filter(function (m) {
        if (String(m.id).indexOf('cat-') !== 0) return true;
        return doses5.some(function (d) { return d.medId === m.id; });
      }));
    }
    // v6: 이지엔6프로(덱시부프로펜) 최소 복용 간격 4→6시간 정정 (기존 4시간은 오류)
    if (ver < 6 && storage.has(KEY.meds)) {
      storage.set(KEY.meds, storage.get(KEY.meds, []).map(function (m) {
        if (m.name && m.name.indexOf('이지엔6프로') >= 0 && m.type === 'interval' && m.intervalHours === 4) {
          m.intervalHours = 6;
        }
        return m;
      }));
    }
    storage.set(KEY.migr, 6);
  }

  function getDoses() { return storage.get(KEY.doses, []); }
  function saveDoses(doses) { storage.set(KEY.doses, doses); }

  function isPeriodOn() { return storage.get(KEY.periodOn, false); } // 기본 꺼짐, 설정에서 켬
  // 기록이 한 번뿐이면 간격을 계산할 수 없다. 그때 쓰는 기본값 (아이폰 건강과 같은 방식)
  var DEF_CYCLE = 28, DEF_PLEN = 5;
  var CYCLE_MIN = 15, CYCLE_MAX = 60, PLEN_MIN = 1, PLEN_MAX = 14;
  function clampNum(v, lo, hi, dflt) {
    v = Number(v);
    return (isFinite(v) && v >= lo && v <= hi) ? Math.round(v) : dflt;
  }
  function cycleLen() { return clampNum(storage.get(KEY.cycleLen, DEF_CYCLE), CYCLE_MIN, CYCLE_MAX, DEF_CYCLE); }
  function periodLenSet() { return clampNum(storage.get(KEY.periodLen, DEF_PLEN), PLEN_MIN, PLEN_MAX, DEF_PLEN); }

  /* ===== 화면 테마 ===== */
  function getTheme() { return storage.get(KEY.theme, 'system'); }
  function resolvedDark(t) {
    if (t === 'dark') return true;
    if (t === 'light') return false;
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }
  function applyTheme() {
    var t = getTheme();
    var root = document.documentElement;
    if (t === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', t);
    // 상태바 색(standalone PWA)도 맞춤
    var color = resolvedDark(t) ? '#0E0E10' : '#F4F4F5';
    document.querySelectorAll('meta[name="theme-color"]').forEach(function (m) {
      m.removeAttribute('media');
      m.setAttribute('content', color);
    });
  }

  /* ===== 데이터 백업(내보내기/불러오기) — 파일 하나로 저장·복원 ===== */
  // 현재 데이터 전체를 한 덩어리로 (파일 내보내기·클라우드 백업 공용)
  function snapshotData() {
    return {
      meds: storage.get(KEY.meds, []),
      favorites: storage.get(KEY.favorites, []),
      doses: storage.get(KEY.doses, []),
      period: storage.get(KEY.period, []),
      spotting: storage.get(KEY.spotting, []),
      periodOn: storage.get(KEY.periodOn, false),
      cycleLen: cycleLen(),
      periodLen: periodLenSet(),
      theme: getTheme()
    };
  }
  // 스냅샷을 실제 저장소에 반영 (파일 불러오기·클라우드 복원 공용)
  function applySnapshot(data) {
    if (!data || !Array.isArray(data.meds)) throw new Error('형식이 올바르지 않아요');
    storage.set(KEY.meds, data.meds || []);
    if (Array.isArray(data.favorites)) storage.set(KEY.favorites, data.favorites);
    storage.set(KEY.doses, Array.isArray(data.doses) ? data.doses : []);
    storage.set(KEY.period, Array.isArray(data.period) ? data.period : []);
    storage.set(KEY.spotting, Array.isArray(data.spotting) ? data.spotting : []);
    storage.set(KEY.periodOn, !!data.periodOn);
    // 이 값들이 없는 옛 백업을 되돌릴 때 지금 설정을 기본값으로 덮어쓰지 않도록 있을 때만 쓴다
    if (data.cycleLen) storage.set(KEY.cycleLen, clampNum(data.cycleLen, CYCLE_MIN, CYCLE_MAX, DEF_CYCLE));
    if (data.periodLen) storage.set(KEY.periodLen, clampNum(data.periodLen, PLEN_MIN, PLEN_MAX, DEF_PLEN));
    if (data.theme) storage.set(KEY.theme, data.theme);
  }
  function recordCount(data) {
    if (!data) return 0;
    return (data.meds || []).length + (data.doses || []).length +
      (data.period || []).length + (data.spotting || []).length;
  }

  function exportData() {
    var payload = {
      app: 'med-tracker',
      version: 1,
      exportedAt: new Date().toISOString(),
      cloudKey: storage.get(KEY.cloudKey, null), // 복구 코드도 함께 보관 (코드 분실 대비)
      data: snapshotData()
    };
    var json = JSON.stringify(payload, null, 2);
    var name = '복약백업.json'; // 고정 이름 — 같은 위치에 저장하면 항상 최신 하나로 덮어씀
    var blob = new Blob([json], { type: 'application/json' });
    var file = null;
    try { file = new File([blob], name, { type: 'application/json' }); } catch (e) { file = null; }
    // 모바일: 공유 시트로 '파일에 저장'/카톡 등 선택
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: '복약 백업' }).catch(function () {});
      return;
    }
    // 폴백(데스크톱 등): 파일 다운로드
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function importData(file, done) {
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var obj = JSON.parse(reader.result);
        var data = obj && obj.data ? obj.data : obj;
        applySnapshot(data);
        // 백업 파일에 복구 코드가 있으면 같이 복원 (다른 폰에서 이어 쓰기)
        if (obj && obj.cloudKey && !storage.get(KEY.cloudKey, null)) {
          storage.set(KEY.cloudKey, obj.cloudKey);
        }
        done(true, '');
      } catch (e) { done(false, e.message || '불러오기 실패'); }
    };
    reader.onerror = function () { done(false, '파일을 읽지 못했어요'); };
    reader.readAsText(file);
  }

  /* ===== 클라우드 백업 =====
     안전 원칙
      1) 저장은 항상 로컬이 먼저. 업로드는 뒤에서 조용히, 실패해도 로컬은 그대로.
      2) 새 기기는 백업 꺼짐으로 시작 → 빈 데이터가 클라우드를 덮어쓰는 사고 원천 차단.
      3) 복원은 사용자가 직접 누를 때만. 자동으로 내려받아 덮어쓰지 않음.
      4) 기록이 하나도 없으면 자동 업로드하지 않음. */
  /* ===== 도움말 — 긴 설명은 제목 옆 '?'를 눌렀을 때만 레이어로 ===== */
  var HELP = {
    fav: {
      title: '자주 찾는 약',
      body: '홈에서 <b>약 추가</b>를 누르면 이름 목록 맨 위에 ★로 나와요.<br>' +
            '여기에 추가해도 홈 화면에는 바로 뜨지 않아요 — 홈에 올릴 약은 홈에서 직접 추가하세요.'
    },
    backup: {
      title: '데이터 백업',
      body: '기록을 파일 하나로 저장하고 복원해요.<br><br>' +
            '<b>내보내기</b> → \'파일에 저장\'을 고르면 백업 파일이 만들어져요.<br>' +
            '<b>불러오기</b> → 저장해둔 파일을 고르면 그 시점으로 복원돼요.<br><br>' +
            '이 파일에는 클라우드 <b>복구 코드</b>도 함께 저장돼요.'
    },
    cloud: {
      title: '클라우드 백업',
      body: '기록이 이 기기에만 있으면 폰을 잃어버릴 때 같이 사라져요. ' +
            '자동 백업을 켜면 기록이 바뀔 때마다 사본이 클라우드에 저장돼요.<br><br>' +
            '<b>복구 코드는 비밀번호와 같아요.</b> 다른 곳에 적어두시고 남에게 알려주지 마세요. ' +
            '이 코드를 아는 경우에만 백업을 열 수 있어요.<br><br>' +
            '새 폰에서는 <b>코드로 복원</b>에 이 코드를 넣으면 기록이 돌아와요. ' +
            '내보내기 파일에도 코드가 함께 저장돼요.<br><br>' +
            '저장은 항상 이 기기에 먼저 하고, 인터넷이 안 되면 백업만 건너뛰어요.'
    },
    notif: {
      title: '복약 알림',
      body: '<b>다음 복용 시각</b>이 되면 알림이 와요. 앱이 꺼져 있어도 잠금화면에 떠요.<br><br>' +
            '여기선 이 기기에서 알림을 받을지만 정하고, ' +
            '<b>약마다 알림을 켜고 시각을 정하는 건 약 관리</b>에서 해요.<br><br>' +
            '알림 시각은 <b>마지막으로 먹은 시각 + 간격</b>으로 계산해요. ' +
            '복용 체크 약은 마지막 복용 + 24시간이에요. 아직 한 번도 안 먹은 약은 기준이 없어서 알림이 안 가요.<br><br>' +
            '<b>홈 화면에 추가한 앱</b>에서만 켤 수 있어요 (사파리 탭에서는 iOS가 막아둬요).<br><br>' +
            '알림은 <b>이 기기에만</b> 적용돼요. 다른 폰에서는 거기서 따로 켜면 돼요. ' +
            '인터넷이 잠깐 끊겨 있으면 연결된 뒤에 도착해요.'
    }
  };
  function helpBtn(key) {
    return '<button class="help-btn" data-help="' + key + '" aria-label="설명 보기">' + ICON.help + '</button>';
  }
  function showHelp(key) {
    var h = HELP[key];
    if (h) showNote(h.title, h.body);
  }
  // 짧은 안내 레이어 — 도움말과 '왜 못 켜는지' 안내에 공용으로 쓴다
  function showNote(title, body) {
    var wrap = document.createElement('div');
    wrap.className = 'help-overlay';
    wrap.innerHTML =
      '<div class="help-card" role="dialog" aria-modal="true">' +
        '<h3>' + title + '</h3>' +
        '<p>' + body + '</p>' +
        '<button class="pill-btn" data-help-close>확인</button>' +
      '</div>';
    function close() { if (wrap.parentNode) wrap.parentNode.removeChild(wrap); }
    wrap.addEventListener('click', function (e) {
      if (e.target === wrap || e.target.hasAttribute('data-help-close')) close();
    });
    document.body.appendChild(wrap);
  }
  function bindHelp() {
    app.querySelectorAll('[data-help]').forEach(function (b) {
      b.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        showHelp(b.getAttribute('data-help'));
      });
    });
  }

  function uuid4() {
    try {
      if (crypto && crypto.randomUUID) return crypto.randomUUID();
      var b = new Uint8Array(16);
      crypto.getRandomValues(b);
      b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
      var h = [].map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
      return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
    } catch (e) {
      // crypto를 못 쓰는 환경 폴백 (품질은 낮지만 동작은 함)
      return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        var r = Math.random() * 16 | 0;
        return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
      });
    }
  }
  function cloudKey() { return storage.get(KEY.cloudKey, null); }
  function ensureCloudKey() {
    var k = cloudKey();
    if (!k) { k = uuid4(); storage.set(KEY.cloudKey, k); }
    return k;
  }
  function cloudOn() { return !!storage.get(KEY.cloudOn, false); }
  var CLOUD_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

  // Supabase RPC 호출 — 라이브러리 없이 fetch만 사용(오프라인에서도 앱이 멀쩡하도록)
  function cloudRpc(fn, body, done) {
    if (typeof fetch !== 'function') { done(false, '이 브라우저에선 사용할 수 없어요'); return; }
    var ctl = null, timer = null;
    try { ctl = new AbortController(); timer = setTimeout(function () { ctl.abort(); }, 15000); } catch (e) {}
    fetch(CLOUD.url + '/rest/v1/rpc/' + fn, {
      method: 'POST',
      headers: {
        'apikey': CLOUD.key,
        'Authorization': 'Bearer ' + CLOUD.key,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: ctl ? ctl.signal : undefined
    }).then(function (res) {
      if (timer) clearTimeout(timer);
      return res.text().then(function (t) {
        if (!res.ok) {
          var msg = t;
          try { msg = (JSON.parse(t).message) || t; } catch (e2) {}
          done(false, 'HTTP ' + res.status + ' · ' + (msg || '요청 실패'));
          return;
        }
        var val = null;
        try { val = t ? JSON.parse(t) : null; } catch (e3) { val = t; }
        done(true, val);
      });
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      done(false, (err && err.name === 'AbortError') ? '시간 초과' : '네트워크에 연결할 수 없어요');
    });
  }

  function cloudPush(key, done) {
    var data = snapshotData();
    cloudRpc('med_backup_put', { p_key: key, p_data: { app: 'med-tracker', version: 1, data: data } },
      function (ok, res) {
        if (ok) storage.set(KEY.cloudAt, Date.now());
        done(ok, res);
      });
  }
  function cloudFetch(key, done) { cloudRpc('med_backup_get', { p_key: key }, done); }
  function cloudInfo(key, done) { cloudRpc('med_backup_info', { p_key: key }, done); }

  // 데이터가 바뀌면 잠시 뒤 한 번만 업로드 (연속 저장 시 묶어서 처리)
  var pushTimer = null;
  function scheduleCloudPush() {
    if (!cloudOn() || !cloudKey()) return;
    if (recordCount(snapshotData()) === 0) return; // 빈 상태는 절대 자동 업로드하지 않음
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      pushTimer = null;
      cloudPush(cloudKey(), function () { /* 실패해도 로컬은 그대로 */ });
    }, 4000);
  }
  // 아직 못 올린 변경이 있는지 (오프라인이었거나 업로드 실패한 경우)
  function cloudPending() {
    return (storage.get(KEY.dataAt, 0) || 0) > (storage.get(KEY.cloudAt, 0) || 0);
  }
  // 앱을 다시 열거나 인터넷이 돌아오면 밀린 백업을 자동으로 올림
  function cloudCatchUp() {
    if (!cloudOn() || !cloudKey() || !cloudPending()) return;
    if (recordCount(snapshotData()) === 0) return;
    cloudPush(cloudKey(), function () { /* 실패하면 다음 기회에 */ });
  }

  /* ===== 복약 알림 =====
     원리: 폰은 스스로 깨어나지 못하므로 '다음 복용 시각'을 서버에 맡겨두고,
     그 시각이 되면 서버가 이 기기로 푸시를 보낸다.
     안전 원칙 — 알림이 안 되더라도 앱 본체와 기록은 아무 영향도 받지 않는다. */

  function pushSupported() {
    return typeof navigator !== 'undefined' && 'serviceWorker' in navigator &&
      typeof window !== 'undefined' && 'PushManager' in window && 'Notification' in window;
  }
  // iOS는 '홈 화면에 추가'한 상태에서만 웹 알림을 허용한다
  function isStandalone() {
    if (window.navigator.standalone === true) return true;
    try { return window.matchMedia('(display-mode: standalone)').matches; } catch (e) { return false; }
  }
  function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent || '');
  }
  function notifOn() { return !!storage.get(KEY.notifOn, false); }
  function notifMeds() {
    var v = storage.get(KEY.notifMeds, []);
    return Array.isArray(v) ? v : [];
  }
  function medNotifOn(id) { return notifMeds().indexOf(id) >= 0; }
  function toggleMedNotif(id) {
    var list = notifMeds(), i = list.indexOf(id);
    if (i >= 0) list.splice(i, 1); else list.push(id);
    storage.set(KEY.notifMeds, list);
  }

  function urlB64ToBytes(b64) {
    var pad = '='.repeat((4 - (b64.length % 4)) % 4);
    var raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function subKey(sub, name) {
    var raw = sub.getKey(name);
    var bytes = new Uint8Array(raw);
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  // 알림 켜기 — 권한 요청 → 푸시 구독 → 서버에 등록. done(ok, 메시지)
  function enableNotif(done) {
    if (!pushSupported()) { done(false, '이 브라우저에선 알림을 쓸 수 없어요'); return; }
    if (isIOS() && !isStandalone()) {
      done(false, '홈 화면에 추가한 앱에서만 켤 수 있어요');
      return;
    }
    Notification.requestPermission().then(function (perm) {
      if (perm !== 'granted') {
        done(false, perm === 'denied' ? 'iOS 설정 > 알림에서 허용해주세요' : '알림 권한이 필요해요');
        return;
      }
      navigator.serviceWorker.ready.then(function (reg) {
        return reg.pushManager.getSubscription().then(function (existing) {
          if (existing) return existing;
          return reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlB64ToBytes(VAPID_PUBLIC)
          });
        });
      }).then(function (sub) {
        sendSubscription(sub, function (ok, res) {
          if (!ok) {
            var msg = typeof res === 'string' ? res : '';
            // 서버에 알림용 함수가 아직 없는 경우 — 원인을 알 수 있게 바꿔서 보여준다
            if (/404|Could not find the function|schema cache/i.test(msg)) {
              msg = '서버에 알림 설정이 아직 안 됐어요';
            }
            done(false, msg || '서버에 등록하지 못했어요');
            return;
          }
          storage.set(KEY.notifOn, true);
          syncAlarms();
          done(true, '알림을 켰어요');
        });
      }).catch(function () {
        done(false, '알림을 켤 수 없어요');
      });
    }).catch(function () {
      done(false, '알림 권한을 확인할 수 없어요');
    });
  }

  // 구독을 서버에 올린다 (같은 주소면 갱신만 됨)
  function sendSubscription(sub, done) {
    cloudRpc('med_push_sub', {
      p_key: ensureCloudKey(),
      p_endpoint: sub.endpoint,
      p_p256dh: subKey(sub, 'p256dh'),
      p_auth: subKey(sub, 'auth')
    }, function (ok, res) {
      if (ok) {
        storage.set(KEY.pushSub, sub.endpoint);
        storage.set(KEY.pushAt, Date.now());
      }
      done(ok, res);
    });
  }

  /* 앱을 열 때마다 구독이 아직 살아 있는지 확인한다.
     구독은 iOS가 갱신하거나 서버가 만료로 판단해 지울 수 있는데,
     그때 다시 등록할 방법이 없으면 알림이 조용히 영영 끊긴다. */
  function ensurePushRegistered() {
    if (!notifOn() || !pushSupported() || !cloudKey()) return;
    if (Notification.permission !== 'granted') return;
    var savedEp = storage.get(KEY.pushSub, null);
    var lastAt = storage.get(KEY.pushAt, 0) || 0;
    navigator.serviceWorker.ready.then(function (reg) {
      return reg.pushManager.getSubscription().then(function (sub) {
        if (sub) return sub;
        // 구독이 사라졌으면 조용히 다시 만든다 (권한이 남아 있으면 물어보지 않음)
        return reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlB64ToBytes(VAPID_PUBLIC)
        }).catch(function () { return null; });
      });
    }).then(function (sub) {
      if (!sub) return;
      // 주소가 바뀌었거나 올린 지 반나절이 지났으면 다시 올린다
      if (sub.endpoint === savedEp && Date.now() - lastAt < 12 * 3600 * 1000) return;
      sendSubscription(sub, function () { /* 실패해도 다음 기회에 */ });
    }).catch(function () { /* noop */ });
  }

  // 알림 끄기 — 구독 해지 + 서버에 남은 예약 삭제 (기록은 건드리지 않음)
  function disableNotif(done) {
    var endpoint = storage.get(KEY.pushSub, null);
    var key = cloudKey();
    storage.set(KEY.notifOn, false);
    storage.set(KEY.pushSub, null);
    storage.set(KEY.pushAt, 0);
    if (key) {
      cloudRpc('med_alarm_sync', { p_key: key, p_alarms: [] }, function () {});
      if (endpoint) cloudRpc('med_push_unsub', { p_key: key, p_endpoint: endpoint }, function () {});
    }
    if (pushSupported()) {
      navigator.serviceWorker.ready.then(function (reg) {
        return reg.pushManager.getSubscription();
      }).then(function (sub) {
        if (sub) return sub.unsubscribe();
      }).catch(function () {}).then(function () { done(true); });
    } else {
      done(true);
    }
  }

  /* 알림 시각 방식
     'interval' (기본) — 마지막 복용 + 간격. 먹은 시각에 따라 매일 조금씩 밀린다.
     'daily'          — 매일 정해진 시각. 밀리지 않는다. */
  function alarmMode(med) { return med.alarmMode === 'daily' ? 'daily' : 'interval'; }
  function alarmTime(med) {
    return /^\d{2}:\d{2}$/.test(med.alarmTime || '') ? med.alarmTime : '21:00';
  }
  // 약의 알림 설정만 바꾸고 나머지 값은 그대로 둔다
  function patchMed(id, patch) {
    saveMeds(getMeds().map(function (m) {
      if (m.id !== id) return m;
      var out = {};
      Object.keys(m).forEach(function (k) { out[k] = m[k]; });
      Object.keys(patch).forEach(function (k) { out[k] = patch[k]; });
      return out;
    }));
  }

  // 매일 정해진 시각 — 다음 차례. 오늘 이미 먹었으면 내일로 넘긴다.
  function nextDailyDue(med) {
    var hm = alarmTime(med).split(':');
    var n = new Date();
    var d = new Date(n.getFullYear(), n.getMonth(), n.getDate(),
                     parseInt(hm[0], 10), parseInt(hm[1], 10), 0, 0);
    if (d.getTime() <= Date.now()) return d.getTime() + DAY_MS;
    return todayDosesForMed(med.id).length ? d.getTime() + DAY_MS : d.getTime();
  }

  // 약 하나의 '다음 알림 시각' — 기준이 없으면 null
  function nextDueFor(med) {
    if (alarmMode(med) === 'daily') return nextDailyDue(med);
    var last = lastDoseForMed(med.id);
    if (!last) return null; // 한 번도 안 먹었으면 간격을 잴 기준이 없음
    if (med.type === 'check') return last.ts + DAY_MS;
    if (!med.intervalHours) return null;
    return last.ts + med.intervalHours * 3600 * 1000;
  }
  function computeAlarms() {
    var on = notifMeds(), now = Date.now(), out = [];
    getMeds().forEach(function (med) {
      if (on.indexOf(med.id) < 0) return;
      var due = nextDueFor(med);
      if (!due || due <= now) return; // 이미 지난 건 알릴 필요가 없음
      out.push({
        med_id: med.id,
        title: med.name,
        body: med.type === 'check' ? '오늘 복용할 시간이에요' : '이제 드셔도 돼요',
        due_at: new Date(due).toISOString(),
        // 매일 정해진 시각이면 서버가 보낸 뒤 다음 날 것을 스스로 잡는다.
        // (간격 기준은 '언제 먹었는지'에 따라 달라져서 서버가 계산할 수 없다)
        repeat_daily: alarmMode(med) === 'daily'
      });
    });
    return out;
  }

  // 서버의 예약 목록을 지금 상태로 통째로 맞춤 (같은 내용이면 호출하지 않음)
  var alarmTimer = null, alarmSig = null;
  function syncAlarms() {
    if (!cloudKey()) return;
    var list = notifOn() ? computeAlarms() : [];
    var sig = JSON.stringify(list);
    if (sig === alarmSig) return;
    cloudRpc('med_alarm_sync', { p_key: cloudKey(), p_alarms: list }, function (ok) {
      if (ok) alarmSig = sig;
    });
  }
  function scheduleAlarmSync() {
    if (!notifOn() && alarmSig === null) return;
    if (alarmTimer) clearTimeout(alarmTimer);
    alarmTimer = setTimeout(function () { alarmTimer = null; syncAlarms(); }, 4000);
  }

  /* ===== 약 목록 통합 =====
     홈에 있는 약(mt.meds)과 즐겨찾기(mt.favorites)를 이름으로 묶어 한 줄로 본다.
     저장 구조는 그대로 두고 보기만 합친다. */
  function medEntries() {
    var out = [], idx = {};
    getMeds().forEach(function (m) {
      idx[m.name] = { name: m.name, home: m, fav: null };
      out.push(idx[m.name]);
    });
    getFavorites().forEach(function (f) {
      if (idx[f.name]) { idx[f.name].fav = f; return; }
      idx[f.name] = { name: f.name, home: null, fav: f };
      out.push(idx[f.name]);
    });
    return out;
  }
  function entryByName(name) {
    var list = medEntries();
    for (var i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
    return null;
  }
  // 홈에 올리고 내리기 — 삭제가 아니라 '이동'이라 약 id가 유지되고 복용 이력이 계속 이어진다
  function setEntryHome(entry, on) {
    var meds = getMeds(), favs = getFavorites();
    if (on) {
      if (entry.home || !entry.fav) return;
      favs = favs.filter(function (f) { return f.id !== entry.fav.id; });
      meds.push(entry.fav);
    } else {
      if (!entry.home) return;
      meds = meds.filter(function (m) { return m.id !== entry.home.id; });
      // 같은 이름의 즐겨찾기 사본이 있으면 지우고, 기록이 붙어 있는 쪽을 남긴다
      favs = favs.filter(function (f) { return f.name !== entry.home.name; });
      favs.push(entry.home);
    }
    saveMeds(meds);
    saveFavorites(favs);
  }
  function toggleEntryFav(entry) {
    var favs = getFavorites();
    if (entry.fav) {
      saveFavorites(favs.filter(function (f) { return f.id !== entry.fav.id; }));
    } else if (entry.home) {
      var copy = {};
      Object.keys(entry.home).forEach(function (k) { copy[k] = entry.home[k]; });
      copy.id = uid(); // 홈의 약과 별개 항목 — 홈 쪽 id(복용 이력)는 건드리지 않는다
      favs.push(copy);
      saveFavorites(favs);
    }
  }
  function deleteEntry(entry) {
    if (entry.home) saveMeds(getMeds().filter(function (m) { return m.id !== entry.home.id; }));
    if (entry.fav) saveFavorites(getFavorites().filter(function (f) { return f.id !== entry.fav.id; }));
  }
  function entryAlarmOn(entry) { return !!(entry.home && notifOn() && medNotifOn(entry.home.id)); }

  function dosesForMed(medId) {
    return getDoses().filter(function (d) { return d.medId === medId; });
  }
  function todayDosesForMed(medId) {
    var tk = todayKey();
    return dosesForMed(medId).filter(function (d) { return dateKey(d.ts) === tk; });
  }
  function lastDoseForMed(medId) {
    var list = dosesForMed(medId);
    if (!list.length) return null;
    return list.reduce(function (a, b) { return a.ts > b.ts ? a : b; });
  }
  function logDose(medId) {
    var doses = getDoses();
    doses.push({ id: uid(), medId: medId, ts: Date.now() });
    saveDoses(doses);
  }
  function addDoseAt(medId, ts) {
    var doses = getDoses();
    doses.push({ id: uid(), medId: medId, ts: ts });
    saveDoses(doses);
  }
  function removeDose(doseId) {
    saveDoses(getDoses().filter(function (d) { return d.id !== doseId; }));
  }
  // 성공 시 true, 미래 시각이면 저장하지 않고 false
  function setDoseTime(doseId, hhmm) {
    var target = getDoses().find(function (d) { return d.id === doseId; });
    if (!target) return true;
    var newTs = applyTimeToTs(target.ts, hhmm);
    if (newTs > Date.now()) return false;
    saveDoses(getDoses().map(function (d) {
      return d.id === doseId ? { id: d.id, medId: d.medId, ts: newTs } : d;
    }));
    return true;
  }

  /* ===== 생리주기 ===== */
  function getPeriodDays() { return storage.get(KEY.period, []); }
  function togglePeriodDay(key) {
    var days = getPeriodDays();
    if (days.indexOf(key) >= 0) {
      days = days.filter(function (k) { return k !== key; });
    } else {
      days.push(key);
    }
    storage.set(KEY.period, days);
  }
  // 기간(시작~종료)을 생리 일자들로 추가
  function addPeriodRange(startKey, endKey) {
    var days = getPeriodDays();
    var k = startKey;
    while (k <= endKey) {
      if (days.indexOf(k) < 0) days.push(k);
      k = addDays(k, 1);
    }
    storage.set(KEY.period, days);
  }
  // 에피소드(시작~종료)에 속한 일자 전체 삭제
  function removePeriodRange(startKey, endKey) {
    storage.set(KEY.period, getPeriodDays().filter(function (k) {
      return k < startKey || k > endKey;
    }));
  }
  // 연속된 날들을 에피소드(한 번의 생리)로 묶기
  function episodesFrom(days) {
    var sorted = days.slice().sort();
    var eps = [];
    sorted.forEach(function (k) {
      var cur = eps[eps.length - 1];
      if (cur && diffDays(cur.end, k) === 1) cur.end = k;
      else eps.push({ start: k, end: k });
    });
    return eps;
  }
  function periodEpisodes() { return episodesFrom(getPeriodDays()); }

  // 부정출혈(별도 저장 — 예측 계산엔 절대 포함 안 함)
  function getSpottingDays() { return storage.get(KEY.spotting, []); }
  function addSpottingRange(startKey, endKey) {
    var days = getSpottingDays();
    var k = startKey;
    while (k <= endKey) { if (days.indexOf(k) < 0) days.push(k); k = addDays(k, 1); }
    storage.set(KEY.spotting, days);
  }
  function removeSpottingRange(startKey, endKey) {
    storage.set(KEY.spotting, getSpottingDays().filter(function (k) { return k < startKey || k > endKey; }));
  }
  function toggleSpottingDay(key) {
    var days = getSpottingDays();
    if (days.indexOf(key) >= 0) days = days.filter(function (k) { return k !== key; });
    else days.push(key);
    storage.set(KEY.spotting, days);
  }
  function spottingEpisodes() { return episodesFrom(getSpottingDays()); }
  // 기록이 2번 이상이면 실제 간격의 평균(최근 6주기)으로,
  // 1번뿐이면 설정해 둔 주기 값으로 계산한다. estimated가 그 구분이다.
  function cycleStats() {
    var eps = periodEpisodes();
    if (!eps.length) return null;
    var stats = { episodes: eps, avgCycle: null, nextStart: null, predDays: [], estimated: false };
    var avg, avgLen;

    if (eps.length >= 2) {
      var gaps = [];
      for (var i = 1; i < eps.length; i++) {
        gaps.push(diffDays(eps[i - 1].start, eps[i].start));
      }
      gaps = gaps.slice(-6);
      avg = Math.round(gaps.reduce(function (a, b) { return a + b; }, 0) / gaps.length);
      var lenSum = 0;
      eps.forEach(function (e) { lenSum += diffDays(e.start, e.end) + 1; });
      avgLen = Math.max(1, Math.round(lenSum / eps.length));
    } else {
      // 시작일은 알지만 간격을 모르는 상태 — 설정값으로 메운다
      avg = cycleLen();
      avgLen = periodLenSet();
      stats.estimated = true;
    }

    var lastStart = eps[eps.length - 1].start;
    var nextStart = addDays(lastStart, avg);
    stats.avgCycle = avg;
    stats.avgLen = avgLen;
    stats.nextStart = nextStart;

    // 예측 날짜 목록은 여기서 만들지 않는다. 몇 주기치를 미리 만들어 두면
    // 그 끝을 넘어간 달부터 다시 표시가 끊긴다. 달력이 보고 있는 달을
    // cycleMarks()에 넘겨 그때그때 계산한다 — 몇 년 뒤를 넘겨도 채워진다.
    stats.lastStart = lastStart;
    // 통계 화면이 쓰는 '다음 한 번' 값
    // 배란 예정일 = 생리 시작 14일 전(황체기 평균), 가임기 = 배란 -5 ~ +1일
    stats.ovulation = addDays(nextStart, -14);
    stats.fertileStart = addDays(stats.ovulation, -5);
    stats.fertileEnd = addDays(stats.ovulation, 1);
    return stats;
  }

  // fromKey~toKey 구간에 걸치는 예측만 계산한다 (달력이 보고 있는 달).
  // 구간을 덮는 주기 번호만 돌기 때문에 몇 년 뒤를 봐도 비지 않는다.
  function cycleMarks(stats, fromKey, toKey) {
    var marks = { pred: {}, ovul: {}, fertile: {} };
    if (!stats || !stats.avgCycle) return marks;
    var avg = stats.avgCycle;
    // 가임기는 생리 시작보다 최대 19일 앞서므로 앞뒤로 한 주기씩 여유를 둔다
    var first = Math.max(1, Math.floor(diffDays(stats.lastStart, fromKey) / avg) - 1);
    var last = Math.ceil(diffDays(stats.lastStart, toKey) / avg) + 1;
    for (var c = first; c <= last; c++) {
      var start = addDays(stats.lastStart, avg * c);
      for (var d = 0; d < stats.avgLen; d++) marks.pred[addDays(start, d)] = true;
      var ov = addDays(start, -14);
      marks.ovul[ov] = true;
      for (var f = -5; f <= 1; f++) marks.fertile[addDays(ov, f)] = true;
    }
    return marks;
  }

  /* ===== 상태/라우팅 ===== */
  var now0 = new Date();
  var state = {
    screen: 'home',
    editMedId: null,
    detailMedId: null,
    returnTo: 'home',             // medForm에서 돌아갈 화면
    timeEdit: null,               // {kind:'dose'|'check', id}
    calY: now0.getFullYear(),
    calM: now0.getMonth(),        // 0-11
    selKey: todayKey(),
    sortMode: false,              // 홈 약 순서 변경 모드
    sortIds: null,                // 정렬 모드 임시 순서 (id 배열)
    periodFilter: 'all',          // 생리 기록 목록 필터: 'all'|'period'|'spotting'
    histMonth: 'all',             // 복용 내역에서 보고 있는 달 ('all' | 'YYYY-MM')
    histLimit: 0                  // 복용 내역에 지금까지 펼친 건수 (0이면 기본값 사용)
  };
  var app = document.getElementById('app');
  var tickTimer = null;

  function go(screen, opts) {
    opts = opts || {};
    state.screen = screen;
    if ('editMedId' in opts) state.editMedId = opts.editMedId;
    else if (screen !== 'medForm') state.editMedId = null;
    if ('detailMedId' in opts) state.detailMedId = opts.detailMedId;
    if ('returnTo' in opts) state.returnTo = opts.returnTo;
    state.favMode = !!opts.favMode; // '자주 찾는 약' 추가 모드 (mt.favorites 저장, 홈엔 안 뜸)
    state.timeEdit = null;
    state.periodAdd = false;
    state.doseAdd = false;
    state.calDoseAdd = false;   // 달력 날짜 패널의 '복용 기록 추가' 폼
    state.sortMode = false; // 다른 화면으로 이동하면 정렬 모드 해제
    state.sortIds = null;
    state.histMonth = 'all'; // 복용 내역 보기 상태도 초기화
    state.histLimit = 0;
    render();
  }

  function render() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }

    switch (state.screen) {
      case 'settings': renderSettings(); break;
      case 'medForm': renderMedForm(); break;
      case 'calendar': renderCalendar(); break;
      case 'medDetail': renderMedDetail(); break;
      case 'period':
        if (isPeriodOn()) { renderPeriod(); }
        else { state.screen = 'home'; render(); }
        break;
      default: renderTrackerHome();
    }
  }

  /* ===== 간격 트래커 홈 ===== */
  function renderTrackerHome() {
    if (state.sortMode) { renderSortMode(); return; }
    app.className = '';
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } // 직접 재호출 시 이전 타이머 정리
    var meds = getMeds();

    var sortBtn = meds.length >= 2
      ? '<button class="sort-toggle" id="sort-on" aria-label="약 순서 변경">' + ICON.sort + '정렬</button>'
      : '';
    var html =
      '<header class="screen-head with-action">' +
        '<div><h1>복약 트래커</h1>' +
        '<p class="sub">' + esc(fmtDateLong(Date.now())) + '</p></div>' +
        sortBtn +
      '</header>';

    if (!meds.length) {
      html += '<div class="empty">등록된 약이 없어요.<br>아래 버튼으로 추가해 주세요.</div>';
    } else {
      meds.forEach(function (med) { html += medCardHtml(med); });
    }

    html += '<button class="pill-btn secondary" id="add-med">+ 약 추가</button>';
    html += bottomNavHtml('home');
    app.innerHTML = html;

    bindMedCards();
    document.getElementById('add-med').addEventListener('click', function () {
      go('medForm', { editMedId: null, returnTo: 'home' });
    });
    var sortOn = document.getElementById('sort-on');
    if (sortOn) sortOn.addEventListener('click', function () {
      state.sortMode = true;
      state.sortIds = getMeds().map(function (m) { return m.id; }); // 현재 순서로 시작
      renderTrackerHome();
    });
    bindBottomNav();

    // 대기 중 약의 링 카운트다운을 매초 갱신 (상태 전환 시 전체 재렌더)
    var renderedDay = todayKey();
    tickTimer = setInterval(function () {
      if (state.screen !== 'home') { clearInterval(tickTimer); return; }
      // 자정을 넘기면 '오늘 N회' 집계·버튼 상태가 바뀌므로 한 번 전체 갱신
      if (todayKey() !== renderedDay) { renderTrackerHome(); return; }
      var needFull = false;
      // 유예 시간에 들어가 버튼이 활성화돼야 하는데 아직 비활성이면 전체 갱신
      function graceOpened(m, allowed) {
        if (!allowed) return false;
        var card = document.querySelector('[data-med="' + m.id + '"]');
        if (!card) return false;
        var btn = card.querySelector('button.pill-btn');
        return !!btn && btn.disabled && !btn.classList.contains('done');
      }
      getMeds().forEach(function (m) {
        if (m.type === 'check') {
          var crk = computeCheckRing(m);
          var cel = document.getElementById('crc-' + m.id);
          if (crk.active) {
            if (cel) cel.textContent = fmtHM(crk.remainMs); else needFull = true;
            if (graceOpened(m, crk.canLog)) needFull = true;
          } else if (cel) needFull = true; // 24시간 지남/날짜 바뀜 → 링 제거 위해 전체 갱신
          return;
        }
        var cs = computeInterval(m);
        var el = document.getElementById('rc-' + m.id);
        if (!cs.ready && !cs.reached) {
          if (el) el.textContent = fmtCountdown(cs.remainMs);
          else needFull = true;       // 새로 대기 상태가 됨
          if (graceOpened(m, cs.nearReady)) needFull = true;
        } else if (el) {
          needFull = true;            // 복용 가능/최대로 전환됨
        }
      });
      if (needFull) renderTrackerHome();
    }, 1000);
  }

  /* ===== 홈 약 순서 변경(정렬) 모드 ===== */
  function renderSortMode() {
    app.className = '';
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    var meds = getMeds();
    var byId = {};
    meds.forEach(function (m) { byId[m.id] = m; });
    // 저장 이후 삭제된 약이 있을 수 있으니 유효 id만, 누락된 약은 뒤에 보충
    var ids = (state.sortIds || []).filter(function (id) { return byId[id]; });
    meds.forEach(function (m) { if (ids.indexOf(m.id) < 0) ids.push(m.id); });
    state.sortIds = ids;

    var rows = ids.map(function (id, i) {
      var m = byId[id];
      var kind = m.type === 'check' ? '체크' : '간격';
      var upOff = i === 0 ? ' off' : '';
      var downOff = i === ids.length - 1 ? ' off' : '';
      return (
        '<div class="sort-card">' +
          '<span class="sort-handle">' + ICON.grip + '</span>' +
          '<span class="sort-name">' + esc(m.name) + '<span class="sort-kind"> · ' + kind + '</span></span>' +
          '<div class="sort-arrows">' +
            '<button class="sort-arrow' + upOff + '" data-up="' + esc(id) + '" aria-label="위로">' + ICON.arrowUp + '</button>' +
            '<button class="sort-arrow' + downOff + '" data-down="' + esc(id) + '" aria-label="아래로">' + ICON.arrowDown + '</button>' +
          '</div>' +
        '</div>'
      );
    }).join('');

    app.innerHTML =
      '<div class="sort-bar">' +
        '<div class="sort-title">약 순서 변경</div>' +
        '<div class="sort-bar-btns">' +
          '<button class="sb-btn cancel" id="sort-cancel">취소</button>' +
          '<button class="sb-btn done" id="sort-done">완료</button>' +
        '</div>' +
      '</div>' +
      '<p class="sort-hint">▲▼로 순서를 바꾸고 <b>완료</b>를 누르면 저장, <b>취소</b>하면 원래대로 돌아가요.</p>' +
      '<div class="sort-list">' + rows + '</div>';

    function move(id, dir) {
      var i = state.sortIds.indexOf(id);
      var j = i + dir;
      if (i < 0 || j < 0 || j >= state.sortIds.length) return;
      var arr = state.sortIds.slice();
      var tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
      state.sortIds = arr;
      renderSortMode();
    }
    [].forEach.call(app.querySelectorAll('[data-up]'), function (b) {
      b.addEventListener('click', function () { move(b.getAttribute('data-up'), -1); });
    });
    [].forEach.call(app.querySelectorAll('[data-down]'), function (b) {
      b.addEventListener('click', function () { move(b.getAttribute('data-down'), 1); });
    });
    document.getElementById('sort-cancel').addEventListener('click', function () {
      state.sortMode = false; state.sortIds = null; // 변경 폐기
      renderTrackerHome();
    });
    document.getElementById('sort-done').addEventListener('click', function () {
      var order = state.sortIds.slice();
      var cur = getMeds();
      cur.sort(function (a, b) { return order.indexOf(a.id) - order.indexOf(b.id); });
      saveMeds(cur); // 순서만 저장 (기록·설정은 그대로)
      state.sortMode = false; state.sortIds = null;
      renderTrackerHome();
    });
  }

  // 간격 트래커 약의 상태·링 진행도 계산 (원시값)
  function computeInterval(med) {
    var now = Date.now();
    var last = lastDoseForMed(med.id);
    var todays = todayDosesForMed(med.id);
    var reached = med.maxPerDay ? todays.length >= med.maxPerDay : false;
    var intervalMs = med.intervalHours * 3600 * 1000;
    var ready = true;
    var remainMs = 0;
    if (last) {
      var nextAt = last.ts + intervalMs;
      if (nextAt > now) { ready = false; remainMs = nextAt - now; }
    }
    var C = 2 * Math.PI * 54;
    var frac = ready ? 1 : Math.min(1, remainMs / intervalMs);
    var dashoffset = reached ? 0 : (ready ? 0 : C * (1 - frac));
    return {
      last: last, reached: reached, ready: ready, remainMs: remainMs,
      // 복용 시각 직전 몇 분은 미리 눌러 기록할 수 있게 허용 (정각까지 기다리지 않도록)
      nearReady: !ready && remainMs <= GRACE_MS,
      intervalMs: intervalMs, C: C, dashoffset: dashoffset,
      ringCls: (reached || ready) ? ' ready' : ''
    };
  }

  function remainLabel(remainMs, br) {
    var totalMin = Math.max(1, Math.ceil(remainMs / 60000)); // 올림(보수적)
    var h = Math.floor(totalMin / 60);
    var m = totalMin % 60;
    if (h > 0 && m > 0) return h + '시간' + (br ? '<br>' : ' ') + m + '분';
    if (h > 0) return h + '시간';
    return m + '분';
  }

  function ringSvg(s) {
    return '<svg viewBox="0 0 120 120" aria-hidden="true">' +
        '<circle class="ring-bg" cx="60" cy="60" r="54"></circle>' +
        '<circle class="ring-fg' + s.ringCls + '" cx="60" cy="60" r="54" ' +
          'stroke-dasharray="' + s.C.toFixed(2) + '" stroke-dashoffset="' + s.dashoffset.toFixed(2) + '" ' +
          'transform="rotate(-90 60 60)"></circle>' +
      '</svg>';
  }

  var DAY_MS = 24 * 3600 * 1000;
  // 복용 체크 약을 날짜가 바뀐 직후 또 먹는 것만 막는 최소 간격.
  // 평소 시각이 조금 밀려도 다음 날 같은 시각에 누를 수 있도록 24시간보다 짧게 둔다.
  var CHECK_MIN_GAP_MS = 12 * 3600 * 1000;
  // 복용 예정 시각 직전 유예 — 이 시간 안에 들면 '먹었어요'를 미리 누를 수 있음
  var GRACE_MS = 3 * 60 * 1000;
  // 복용 내역을 한 번에 보여주는 건수 ('더 보기'로 이만큼씩 추가)
  var HIST_PAGE = 5;
  function fmtHM(ms) { // 남은 시간 H:MM (24시간 스케일용, 초 없음)
    var t = Math.max(0, ms);
    var h = Math.floor(t / 3600000);
    var m = Math.floor((t % 3600000) / 60000);
    return h + ':' + String(m).padStart(2, '0');
  }

  // 복용 체크 약의 상태.
  //
  // 하루 1회 약의 기준은 '오늘 먹었는가'다. 예전처럼 '마지막 복용 + 24시간'으로
  // 막으면 한 번 늦게 기록했을 때 그 시각이 새 기준이 되어 날마다 조금씩 밀린다
  // (12:30 약을 하루 13:10에 기록하면 그 다음부터 12:30에는 영영 못 누른다).
  // 다만 밤늦게 먹고 자정 직후에 또 먹는 것은 막아야 하므로 최소 간격을 둔다.
  //
  // 표시(링)와 차단(버튼)은 기준이 다르다:
  //   - 오늘 먹었으면 24시간 링을 그대로 보여준다 (자정을 넘겨도 끊기지 않게)
  //   - 오늘 안 먹었으면 최소 간격만 지나면 바로 기록할 수 있다
  function computeCheckRing(med) {
    var last = lastDoseForMed(med.id);
    if (!last) return { active: false, last: null, takenToday: false };
    var now = Date.now();

    if (todayDosesForMed(med.id).length) {
      var remain24 = last.ts + DAY_MS - now;
      return {
        active: remain24 > 0, last: last, takenToday: true,
        remainMs: Math.max(0, remain24), nextAt: last.ts + DAY_MS,
        canLog: false,
        frac: Math.max(0, Math.min(1, remain24 / DAY_MS))
      };
    }

    var remainGap = last.ts + CHECK_MIN_GAP_MS - now;
    if (remainGap <= 0) return { active: false, last: last, takenToday: false };
    return {
      active: true, last: last, takenToday: false,
      remainMs: remainGap, nextAt: last.ts + CHECK_MIN_GAP_MS,
      canLog: remainGap <= GRACE_MS, // 예정 시각 직전이면 미리 기록 허용
      frac: Math.max(0, Math.min(1, remainGap / CHECK_MIN_GAP_MS))
    };
  }

  // '내일 21시 0분'처럼 날짜가 넘어가면 앞에 오늘/내일을 붙여 표시
  function fmtWhenKo(ts) {
    var k = dateKey(ts), t = todayKey();
    var prefix = '';
    if (k === addDays(t, 1)) prefix = '내일 ';
    else if (k !== t) prefix = fmtKeyShort(k).replace(' · 오늘', '') + ' ';
    return prefix + fmtTimeKoMin(ts);
  }

  // 부채꼴(파이) 채우기 링 SVG — 남은 비율 frac 만큼 채우되, 소진되는 경계가 12시부터 '시계방향'으로 이동
  function pieRingSvg(frac, centerHtml) {
    var CX = 60, CY = 60, RR = 48, TAU = Math.PI * 2;
    frac = Math.max(0, Math.min(1, frac));
    var fill = '', arc = '';
    if (frac >= 0.999) {
      fill = '<circle class="pring-fill" cx="60" cy="60" r="' + RR + '"></circle>';
      arc = '<circle class="pring-arc" cx="60" cy="60" r="' + RR + '"></circle>';
    } else if (frac > 0.001) {
      // 남은 조각을 12시에서 반시계로 frac 만큼 물러난 지점 ~ 12시 사이에 배치.
      // → 빈(소진된) 조각은 12시부터 시계방향으로 커진다.
      var aEnd = -Math.PI / 2;                 // 12시
      var aStart = -Math.PI / 2 - frac * TAU;  // 채워진 영역의 시작(반시계로 frac)
      var x0 = CX + RR * Math.cos(aStart), y0 = CY + RR * Math.sin(aStart);
      var x1 = CX + RR * Math.cos(aEnd), y1 = CY + RR * Math.sin(aEnd);
      var large = frac > 0.5 ? 1 : 0;
      fill = '<path class="pring-fill" d="M60 60 L' + x0.toFixed(1) + ' ' + y0.toFixed(1) +
        ' A' + RR + ' ' + RR + ' 0 ' + large + ' 1 ' + x1.toFixed(1) + ' ' + y1.toFixed(1) + ' Z"></path>';
      arc = '<path class="pring-arc" fill="none" d="M' + x0.toFixed(1) + ' ' + y0.toFixed(1) +
        ' A' + RR + ' ' + RR + ' 0 ' + large + ' 1 ' + x1.toFixed(1) + ' ' + y1.toFixed(1) + '"></path>';
    }
    return '<svg viewBox="0 0 120 120" aria-hidden="true">' +
        '<circle class="pring-track" cx="60" cy="60" r="' + RR + '"></circle>' +
        fill + arc +
      '</svg>' + (centerHtml || '');
  }

  // 체크 약 홈/상세 공통 파이 링 (중앙: 남은 H:MM)
  function checkRingHtml(med, cr, sizeClass, centerId) {
    var center =
      '<div class="ring-center">' +
        '<div class="rc-time"' + (centerId ? ' id="' + centerId + '"' : '') + '>' + fmtHM(cr.remainMs) + '</div>' +
        '<div class="rc-label">남음</div>' +
      '</div>';
    return '<div class="ring-wrap' + (sizeClass ? ' ' + sizeClass : '') + '">' + pieRingSvg(cr.frac, center) + '</div>';
  }

  // 아직 안 먹은 체크 약의 빈 링 (회색 원 + '복용 전')
  function emptyCheckRingHtml(sizeClass) {
    var center = '<div class="ring-center"><div class="rc-pre">복용 전</div></div>';
    return '<div class="ring-wrap' + (sizeClass ? ' ' + sizeClass : '') + '">' + pieRingSvg(0, center) + '</div>';
  }

  // 마지막 복용 후 이 시간이 지나면 '경과 시간' 표시를 숨기고 깔끔한 '복용 가능'으로 초기화
  var ELAPSED_RESET_MS = 24 * 3600 * 1000;
  function recentElapsed(last) { // 24시간 이내면 경과 문자열, 아니면 null
    if (!last) return null;
    var el = Date.now() - last.ts;
    return el < ELAPSED_RESET_MS ? fmtElapsed(el) : null;
  }

  // 홈 카드용 소형 링 — 원 안엔 남은 시간 카운트다운(H:MM:SS, 매초 감소),
  // 원 밖엔 다음 복용 가능 시각을 라벨과 함께
  function buildIntervalRing(med, sizeClass) {
    var s = computeInterval(med);
    var innerTime, innerLabel, innerId, centerCls, statusLine;
    var elap = recentElapsed(s.last);
    if (s.reached) {
      centerCls = ' max'; innerTime = '오늘<br>최대'; innerLabel = '';
      statusLine = elap ? '마지막 복용 후 <span class="hl">' + esc(elap) + '</span> 지남' : '';
    } else if (s.ready) {
      centerCls = ' ready'; innerTime = '지금<br>가능'; innerLabel = '';
      statusLine = elap ? '마지막 복용 후 <span class="hl">' + esc(elap) + '</span> 지남'
        : (s.last ? '' : '아직 복용 기록이 없어요');
    } else {
      centerCls = ''; innerTime = esc(fmtCountdown(s.remainMs)); innerLabel = '남음';
      innerId = ' id="rc-' + esc(med.id) + '"';
      statusLine = s.nearReady
        ? '<span class="hl">곧 복용 시간</span> · 지금 기록할 수 있어요'
        : '<span class="hl">' + esc(fmtWhenKo(s.last.ts + s.intervalMs)) + '</span> 이후 복용 가능';
    }
    var ringCenter =
      '<div class="ring-center' + centerCls + '">' +
        '<div class="rc-time"' + (innerId || '') + '>' + innerTime + '</div>' +
        (innerLabel ? '<div class="rc-label">' + innerLabel + '</div>' : '') +
      '</div>';
    var frac = (s.reached || s.ready) ? 1 : Math.max(0, Math.min(1, s.remainMs / s.intervalMs));
    var ringHtml =
      '<div class="ring-wrap' + (sizeClass ? ' ' + sizeClass : '') + '">' +
        pieRingSvg(frac, ringCenter) +
      '</div>';
    return { ringHtml: ringHtml, statusLine: statusLine, ready: s.ready, reached: s.reached };
  }

  // 상세용 대형 히어로 링 — 대기 중엔 남은 시간을 매초 감소하는 H:MM:SS로 표시
  function buildDetailHero(med) {
    var s = computeInterval(med);
    var topLabel, bigVal, bigId, subLabel, cls;
    var elap = recentElapsed(s.last); // 24h 이내만, 아니면 null → 경과 숨김(초기화)
    if (s.reached) {
      cls = ' hl'; topLabel = '오늘 최대';
      bigVal = elap || '';
      subLabel = elap ? '마지막 복용 후 지남' : '';
    } else if (s.ready) {
      cls = ' hl'; topLabel = '지금 복용 가능';
      bigVal = elap || '';
      subLabel = elap ? '마지막 복용 후 지남' : (s.last ? '' : '기록 없음');
    } else {
      cls = ''; topLabel = '다음 복용까지';
      bigVal = fmtCountdown(s.remainMs);  // 카운트다운 (매초 감소)
      bigId = ' id="hero-count"';
      subLabel = fmtTimeKoMin(s.last.ts + s.intervalMs) + ' 예정';
    }
    var frac = (s.reached || s.ready) ? 1 : Math.max(0, Math.min(1, s.remainMs / s.intervalMs));
    var waiting = !s.reached && !s.ready && !s.nearReady; // 카운트다운 중(예정 3분 전부터는 허용)
    var heroBtn = waiting
      ? '<button class="pill-btn hero-log" disabled>' + ICON.pillPlus + '먹었어요</button>'
      : '<button class="pill-btn hero-log" id="detail-log">' + ICON.pillPlus + '먹었어요</button>';
    var heroCenter =
      '<div class="hero-center">' +
        // 큰 숫자가 없는 상태('지금 복용 가능' 등)에선 이 문구가 주인공이라 크게
        '<div class="hero-label' + cls + (bigVal ? '' : ' solo') + '">' + topLabel + '</div>' +
        (bigVal ? '<div class="hero-big"' + (bigId || '') + '>' + esc(bigVal) + '</div>' : '') +
        (subLabel ? '<div class="hero-sub">' + esc(subLabel) + '</div>' : '') +
        heroBtn +
      '</div>';
    return '<div class="hero-ring pie">' + pieRingSvg(frac, heroCenter) + '</div>';
  }

  function medCardHtml(med) {
    var isCheck = med.type === 'check';
    var todays = todayDosesForMed(med.id);

    var reached = med.maxPerDay ? todays.length >= med.maxPerDay : false;
    var exceeded = med.maxPerDay ? todays.length > med.maxPerDay : false;
    var countTxt = med.maxPerDay ? todays.length + '/' + med.maxPerDay : todays.length + '회';

    var takenB = todays.length > 0;
    var ivState = isCheck ? null : computeInterval(med);
    // 대기중이라도 예정 시각 3분 전부터는 미리 누를 수 있게 허용
    var ivWaiting = ivState && !ivState.ready && !ivState.reached && !ivState.nearReady;
    var cr = isCheck ? computeCheckRing(med) : null;               // 체크 약 24시간 링(자정 무관)
    var crWaiting = cr && cr.active && !cr.canLog;

    // 먹었어요 버튼:
    //  - 체크 약: 오늘 먹었으면 '오늘 드셨어요!', 자정을 넘겼어도 24시간 전이면 비활성화
    //  - 간격 약: 남은 시간(카운트다운) 표시 중엔 비활성화, 복용 가능해지면 활성화
    var logBtn;
    if (isCheck && takenB) {
      logBtn = '<button class="pill-btn compact done" disabled>' + ICON.check + '오늘 드셨어요!</button>';
    } else if (ivWaiting || crWaiting) {
      logBtn = '<button class="pill-btn compact" disabled>' + ICON.pillPlus + '먹었어요</button>';
    } else {
      logBtn = '<button class="pill-btn compact" data-log="' + esc(med.id) + '">' + ICON.pillPlus + '먹었어요</button>';
    }

    // 우상단 배지: 체크 약이면 개수 태그만, 간격 약이면 오늘 N/최대
    var badgeHtml;
    if (isCheck) {
      badgeHtml = '<span class="count-tag' + (takenB ? ' on' : '') + '">' + countTxt + '</span>';
    } else {
      badgeHtml = '<span class="badge' + (reached ? ' filled' : '') + '">오늘 ' + countTxt + '</span>';
    }
    var titleRow =
      '<div class="mc-title">' +
        '<span class="med-name">' + esc(med.name) + '</span>' +
        '<span class="mc-badge-wrap">' + badgeHtml + '</span>' +
      '</div>';
    var actionsRow = '<div class="mc-actions">' + logBtn + '</div>';

    var statusLine = '';
    var ringHtml = '';
    if (isCheck) {
      var todayLast = todays.length
        ? todays.reduce(function (a, b) { return a.ts > b.ts ? a : b; })
        : null;
      if (todayLast) statusLine = '오늘 ' + esc(fmtTimeKoMin(todayLast.ts)) + ' 복용';
      else if (cr.active && cr.canLog) statusLine = '<span class="hl">곧 복용 시간</span> · 지금 기록할 수 있어요';
      else if (cr.active) statusLine = '<span class="hl">' + esc(fmtWhenKo(cr.nextAt)) + '</span> 이후 복용 가능';
      else statusLine = '오늘 아직 안 드셨어요';
      // 24시간 소진 파이 링(자정을 넘겨도 계속), 24시간 지났으면 빈 링('복용 전')
      ringHtml = cr.active ? checkRingHtml(med, cr, 'sm', 'crc-' + med.id) : emptyCheckRingHtml('sm');
    } else {
      var rv = buildIntervalRing(med, 'sm');
      ringHtml = rv.ringHtml;
      statusLine = rv.statusLine;
    }

    var warn = '';
    if (exceeded) {
      warn = '<div class="warn-banner">오늘 최대치 ' + med.maxPerDay + med.unit + ' 초과 — 현재 ' + todays.length + med.unit + '</div>';
    }

    // 레이아웃: (1) 링 있는 체크 약(오늘 먹음)·간격 약은 [제목·상태·버튼] 세로 스택,
    //          (2) 링 없는 체크 약은 상태와 버튼을 같은 줄(시각 왼쪽·버튼 오른쪽)
    var mcMain;
    if (isCheck && !ringHtml) {
      mcMain = '<div class="mc-main">' + titleRow +
          '<div class="mc-checkrow">' +
            '<p class="status-line">' + (statusLine || '') + '</p>' + logBtn +
          '</div>' +
        '</div>';
    } else {
      var acts = isCheck ? '<div class="mc-actions">' + logBtn + '</div>' : actionsRow;
      mcMain = '<div class="mc-main">' + titleRow +
          (statusLine ? '<p class="status-line">' + statusLine + '</p>' : '') +
          acts +
        '</div>';
    }

    // 스와이프 삭제: 카드를 왼쪽으로 밀면 뒤에서 삭제 버튼이 드러남
    return (
      '<div class="swipe-wrap">' +
        '<button class="swipe-delete" data-del-med="' + esc(med.id) + '" aria-label="약 삭제">' + ICON.trash + '<span>삭제</span></button>' +
        '<section class="card med-card swipe-content" data-med="' + esc(med.id) + '" role="button" tabindex="0">' +
          '<div class="mc-row">' +
            ringHtml +
            mcMain +
          '</div>' +
          warn +
        '</section>' +
      '</div>'
    );
  }

  function closeAllSwipe(except) {
    app.querySelectorAll('.swipe-wrap.open').forEach(function (w) {
      if (w !== except) w.classList.remove('open');
    });
  }

  // 공용 스와이프. moveActions=false: 콘텐츠가 왼쪽으로 밀림(카드).
  // moveActions=true: 콘텐츠는 고정, 뒤 액션이 오른쪽에서 슬라이드 인(복용 내역 행).
  function attachSwipe(wrap, openPx, onTap, moveActions) {
    var content = wrap.querySelector('.swipe-content');
    var mover = moveActions ? wrap.querySelector('.swipe-actions') : content;
    var closedX = moveActions ? openPx : 0;
    var openX = moveActions ? 0 : -openPx;
    var lo = Math.min(openX, closedX), hi = Math.max(openX, closedX);
    var startX = 0, startY = 0, lastDx = 0, dragging = false, moved = false, horiz = false, baseOpen = false;
    content.addEventListener('pointerdown', function (e) {
      startX = e.clientX; startY = e.clientY; lastDx = 0;
      dragging = true; moved = false; horiz = false;
      baseOpen = wrap.classList.contains('open');
      mover.style.transition = 'none';
    });
    content.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var dx = e.clientX - startX, dy = e.clientY - startY;
      lastDx = dx;
      if (!horiz && Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 6) horiz = true;
      if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
      if (horiz) {
        if (e.cancelable) e.preventDefault();
        var t = Math.max(lo, Math.min(hi, (baseOpen ? openX : closedX) + dx));
        mover.style.transform = 'translateX(' + t + 'px)';
      }
    });
    function end() {
      if (!dragging) return;
      dragging = false;
      mover.style.transition = '';
      mover.style.transform = '';
      if (horiz) {
        var t = (baseOpen ? openX : closedX) + lastDx;
        var opened = moveActions ? (t < openPx / 2) : (t < -openPx / 2);
        if (opened) { closeAllSwipe(wrap); wrap.classList.add('open'); }
        else wrap.classList.remove('open');
      }
    }
    content.addEventListener('pointerup', end);
    content.addEventListener('pointercancel', end);
    content.addEventListener('click', function (e) {
      if (e.target.closest('button') || e.target.closest('input')) return;
      if (moved) { e.preventDefault(); return; }
      if (wrap.classList.contains('open')) { wrap.classList.remove('open'); return; }
      if (onTap) onTap();
    });
  }

  function bindMedCards() {
    app.querySelectorAll('.swipe-wrap').forEach(function (wrap) {
      var content = wrap.querySelector('.swipe-content');
      attachSwipe(wrap, 84, function () {
        go('medDetail', { detailMedId: content.getAttribute('data-med') });
      });
    });

    app.querySelectorAll('[data-log]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        logDose(btn.getAttribute('data-log'));
        state.timeEdit = null;
        renderTrackerHome();
      });
    });
    app.querySelectorAll('[data-del-med]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var med = medById(btn.getAttribute('data-del-med'));
        if (med && window.confirm('"' + med.name + '"을(를) 삭제할까요?\n복용 이력은 남아있어요.')) {
          saveMeds(getMeds().filter(function (mm) { return mm.id !== med.id; }));
          renderTrackerHome();
        }
      });
    });
  }

  /* ===== 약 상세 ===== */
  function renderMedDetail() {
    var med = medById(state.detailMedId);
    if (!med) { go('home'); return; }
    app.className = 'no-nav';
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } // 직접 재호출 시 이전 타이머 정리

    var todays = todayDosesForMed(med.id);
    var isCheck = med.type === 'check';

    var summary =
      '<div class="detail-stats">' +
        '<div class="ds-item"><div class="ds-num">' + todays.length + '</div><div class="ds-label">오늘 복용</div></div>' +
        (med.maxPerDay
          ? '<div class="ds-item"><div class="ds-num">' + med.maxPerDay + '</div><div class="ds-label">1일 최대</div></div>'
          : '') +
        (!isCheck
          ? '<div class="ds-item"><div class="ds-num">' + med.intervalHours + '시간</div><div class="ds-label">최소 간격</div></div>'
          : '') +
      '</div>';

    // 상세 상단: 간격 트래커면 대형 히어로 링(버튼 내장), 복용 체크면 상태+버튼
    var topCard;
    if (isCheck) {
      var todayLastD = todays.length
        ? todays.reduce(function (a, b) { return a.ts > b.ts ? a : b; })
        : null;
      var crD = computeCheckRing(med); // '마지막 복용 + 24시간' 기준 (자정과 무관)
      var checkBtn = todayLastD
        ? '<button class="pill-btn check-log-full done" disabled>' + ICON.check + '오늘 드셨어요!</button>'
        : (crD.active && !crD.canLog
            ? '<button class="pill-btn check-log-full" disabled>' + ICON.pillPlus + '먹었어요</button>'
            : '<button class="pill-btn check-log-full" id="detail-log">' + ICON.pillPlus + '먹었어요</button>');
      var heroD = crD.active
        ? '<div class="hero-ring pie">' + pieRingSvg(crD.frac,
            '<div class="hero-center"><div class="hero-label">다음 복용까지</div>' +
            '<div class="hero-big" id="chero-count">' + fmtHM(crD.remainMs) + '</div>' +
            '<div class="hero-sub">' + esc(fmtWhenKo(crD.nextAt)) + ' 예정</div></div>') +
          '</div>'
        : '<div class="hero-ring pie">' + pieRingSvg(0,
            '<div class="hero-center"><div class="hero-label">복용 전</div>' +
            '<div class="hero-sub">오늘 아직 안 드셨어요</div></div>') +
          '</div>';
      topCard =
        '<div class="card detail-hero-card">' +
          heroD + summary + checkBtn +
        '</div>';
    } else {
      topCard =
        '<div class="card detail-hero-card">' +
          buildDetailHero(med) +
          summary +
        '</div>';
    }

    // 전체 기록 (최신순) — 화면엔 월 칩 + '더 보기'로 나눠서 보여줌
    var doses = dosesForMed(med.id)
      .sort(function (a, b) { return b.ts - a.ts; });

    // 월별 집계 (최근 달부터) — 칩과 요약에 사용. 읽기만 하고 기록은 건드리지 않음
    var monthOrder = [], monthCount = {};
    doses.forEach(function (d) {
      var mk = dateKey(d.ts).slice(0, 7); // 'YYYY-MM'
      if (monthCount[mk] == null) { monthCount[mk] = 0; monthOrder.push(mk); }
      monthCount[mk]++;
    });
    var thisMk = todayKey().slice(0, 7);
    var prevD = new Date(); prevD.setDate(1); prevD.setMonth(prevD.getMonth() - 1);
    var prevMk = dateKey(prevD.getTime()).slice(0, 7);

    // 선택된 달이 사라졌으면(기록 삭제 등) 전체로 되돌림
    var selMk = state.histMonth || 'all';
    if (selMk !== 'all' && monthCount[selMk] == null) selMk = 'all';
    var shown = selMk === 'all'
      ? doses
      : doses.filter(function (d) { return dateKey(d.ts).slice(0, 7) === selMk; });
    var limit = state.histLimit || HIST_PAGE;
    var page = shown.slice(0, limit);
    var rest = shown.length - page.length;

    // 제목 옆에 붙일 요약 (월별 횟수는 아래 칩이 보여주므로 여기선 짧게)
    var titleSum = doses.length
      ? '<span class="hist-total">이번 달 ' + (monthCount[thisMk] || 0) + '회 · 전체 ' + doses.length + '회</span>'
      : '';

    var chipsHtml = '';
    if (doses.length) {
      chipsHtml = '<div class="mchips">' +
        '<button class="mchip' + (selMk === 'all' ? ' active' : '') + '" data-hmon="all">전체' +
          '<span class="n">' + doses.length + '</span></button>' +
        monthOrder.map(function (mk) {
          var p = mk.split('-');
          return '<button class="mchip' + (selMk === mk ? ' active' : '') + '" data-hmon="' + mk + '">' +
            Number(p[1]) + '월<span class="n">' + monthCount[mk] + '</span></button>';
        }).join('') +
      '</div>';
    }

    var listHtml = '';
    if (!doses.length) {
      listHtml = '<div class="empty">아직 복용 기록이 없어요.</div>';
    } else if (!page.length) {
      listHtml = '<div class="empty">이 달에는 기록이 없어요.</div>';
    } else {
      page.forEach(function (d) {
        var editing = state.timeEdit && state.timeEdit.kind === 'dose' && state.timeEdit.id === d.id;
        if (editing) {
          listHtml +=
            '<div class="time-edit">' +
              '<input type="time" id="te-input" value="' + timeInputValue(d.ts) + '">' +
              '<button class="pill-btn" data-md-save="' + esc(d.id) + '">저장</button>' +
              '<button class="text-btn" data-md-cancel>닫기</button>' +
            '</div>';
          return;
        }
        // 왼쪽 원에 연·월/일 → 날짜 제목 줄이 필요 없음
        var dt = new Date(d.ts);
        var isToday = dateKey(d.ts) === todayKey();
        var circle =
          '<div class="dcirc' + (isToday ? ' today' : '') + '">' +
            '<span class="ym">' + String(dt.getFullYear()).slice(2) + '.' + (dt.getMonth() + 1) + '</span>' +
            '<span class="dd">' + dt.getDate() + '</span>' +
          '</div>';
        // 밀면 수정·삭제가 드러나는 스와이프 행
        listHtml +=
          '<div class="swipe-wrap row-swipe time-lead">' +
            '<div class="swipe-actions">' +
              '<button class="sw-act edit" data-md-edit="' + esc(d.id) + '">수정</button>' +
              '<button class="sw-act del" data-md-del="' + esc(d.id) + '">삭제</button>' +
            '</div>' +
            '<div class="dose-row swipe-content">' +
              circle +
              '<span class="d-time">' + esc(fmtTimeKoMin(d.ts)) + '</span>' + // 목록은 시·분까지만
              '<span class="d-swipe-hint">' + ICON.chevronL + '</span>' +
            '</div>' +
          '</div>';
      });
      if (rest > 0) {
        listHtml += '<button class="more-btn" id="hist-more">더 보기' +
          '<span class="rest">남은 ' + rest + '건</span></button>';
      }
    }

    // 지난 복용 기록을 날짜·시각 지정해 직접 추가하는 폼
    var nowD = new Date();
    var addForm = state.doseAdd
      ? '<div class="card">' +
          '<div class="form-field"><label for="da-date">날짜</label>' +
            '<input id="da-date" type="date" max="' + todayKey() + '" value="' + todayKey() + '"></div>' +
          '<div class="form-field"><label for="da-time">시각</label>' +
            '<input id="da-time" type="time" value="' + timeInputValue(nowD.getTime()) + '"></div>' +
          '<p class="form-error" id="da-error"></p>' +
          '<div class="form-actions">' +
            '<button class="pill-btn secondary" id="da-cancel">취소</button>' +
            '<button class="pill-btn" id="da-save">기록 추가</button>' +
          '</div>' +
        '</div>'
      : '';

    app.innerHTML =
      '<div class="back-head">' +
        '<button id="back" aria-label="뒤로">←</button>' +
        '<div class="bh-titlerow">' +
          '<h1>' + esc(med.name) + '</h1>' +
        '</div>' +
      '</div>' +
      topCard +
      '<div class="section-head">' +
        '<h2 class="section-title">복용 내역' + titleSum + '</h2>' +
        (state.doseAdd ? '' : '<button class="text-btn" id="dose-add-btn">+ 기록 추가</button>') +
      '</div>' +
      chipsHtml +
      addForm +
      '<div class="card hist-card">' + listHtml + '</div>' +
      '<div class="med-manage">' +
        '<button class="pill-btn secondary" id="edit-med-info">' + ICON.edit + '복용 정보 수정</button>' +
        '<button class="pill-btn danger-outline" id="delete-med">' + ICON.trash + '약 삭제</button>' +
      '</div>';

    document.getElementById('back').addEventListener('click', function () { go('home'); });

    // 월 칩 / 더 보기 — 보기 범위만 바꾸고 기록엔 손대지 않음
    app.querySelectorAll('[data-hmon]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.histMonth = b.getAttribute('data-hmon');
        state.histLimit = 0; // 달을 바꾸면 처음부터
        renderMedDetail();
      });
    });
    var moreBtn = document.getElementById('hist-more');
    if (moreBtn) moreBtn.addEventListener('click', function () {
      state.histLimit = (state.histLimit || HIST_PAGE) + HIST_PAGE;
      renderMedDetail();
    });

    var detailLogBtn = document.getElementById('detail-log');
    if (detailLogBtn) {
      detailLogBtn.addEventListener('click', function () {
        logDose(med.id);
        renderMedDetail();
      });
    }
    document.getElementById('edit-med-info').addEventListener('click', function () {
      go('medForm', { editMedId: med.id, returnTo: 'medDetail' });
    });
    document.getElementById('delete-med').addEventListener('click', function () {
      if (window.confirm('"' + med.name + '"을(를) 삭제할까요?\n복용 이력은 남아있어요.')) {
        saveMeds(getMeds().filter(function (mm) { return mm.id !== med.id; }));
        go('home');
      }
    });
    app.querySelectorAll('.row-swipe').forEach(function (wrap) { attachSwipe(wrap, 140, null, true); });
    app.querySelectorAll('[data-md-edit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.timeEdit = { kind: 'dose', id: btn.getAttribute('data-md-edit') };
        renderMedDetail();
      });
    });
    app.querySelectorAll('[data-md-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        removeDose(btn.getAttribute('data-md-del'));
        renderMedDetail();
      });
    });
    app.querySelectorAll('[data-md-save]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var val = document.getElementById('te-input').value;
        if (val && !setDoseTime(btn.getAttribute('data-md-save'), val)) {
          window.alert('지금보다 미래 시각으로는 저장할 수 없어요.');
          return;
        }
        state.timeEdit = null;
        renderMedDetail();
      });
    });
    app.querySelectorAll('[data-md-cancel]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.timeEdit = null;
        renderMedDetail();
      });
    });

    var addBtn = document.getElementById('dose-add-btn');
    if (addBtn) {
      addBtn.addEventListener('click', function () {
        state.doseAdd = true;
        state.timeEdit = null;
        renderMedDetail();
      });
    }
    if (state.doseAdd) {
      document.getElementById('da-cancel').addEventListener('click', function () {
        state.doseAdd = false;
        renderMedDetail();
      });
      document.getElementById('da-save').addEventListener('click', function () {
        var dateVal = document.getElementById('da-date').value;
        var timeVal = document.getElementById('da-time').value;
        var errEl = document.getElementById('da-error');
        function fail(msg) { errEl.textContent = msg; errEl.style.display = 'block'; }
        if (!dateVal) { fail('날짜를 선택해 주세요.'); return; }
        if (!timeVal) { fail('시각을 입력해 주세요.'); return; }
        var ts = combineDateTime(dateVal, timeVal);
        if (ts > Date.now()) { fail('미래 시각으로는 기록할 수 없어요.'); return; }
        addDoseAt(med.id, ts);
        state.doseAdd = false;
        renderMedDetail();
      });
    }

    // 대기 중일 때만 히어로 카운트다운을 매초 갱신 (복용 가능/최대·폼 열림 땐 멈춤)
    if (!isCheck && !state.doseAdd && !state.timeEdit) {
      var s0 = computeInterval(med);
      if (!s0.ready && !s0.reached) {
        tickTimer = setInterval(function () {
          if (state.screen !== 'medDetail') { clearInterval(tickTimer); return; }
          var s = computeInterval(med);
          var el = document.getElementById('hero-count');
          if (s.ready || s.reached || !el) {
            renderMedDetail(); // 대기 → 복용 가능으로 전환된 순간 1회 전체 갱신
            return;
          }
          // 유예 시간 진입 → 버튼을 활성화하기 위해 한 번 갱신
          var hb = document.querySelector('.hero-log');
          if (s.nearReady && hb && hb.disabled) { renderMedDetail(); return; }
          el.textContent = fmtCountdown(s.remainMs);
        }, 1000);
      }
    } else if (isCheck && !state.doseAdd && !state.timeEdit) {
      // 체크 약 24시간 파이 링 카운트다운 매초 갱신 (자정을 넘겨도 이어짐)
      var detailDay = todayKey();
      tickTimer = setInterval(function () {
        if (state.screen !== 'medDetail') { clearInterval(tickTimer); return; }
        if (todayKey() !== detailDay) { renderMedDetail(); return; } // 날짜 바뀜 → 집계·버튼 갱신
        var crk = computeCheckRing(med);
        var el = document.getElementById('chero-count');
        if (!crk.active) {
          if (el) renderMedDetail(); // 24시간 경과 → 복용 가능 상태로 전환
          return;
        }
        // 유예 시간 진입 → 버튼 활성화를 위해 한 번 갱신
        var cb = document.querySelector('.check-log-full');
        if (crk.canLog && cb && cb.disabled && !cb.classList.contains('done')) { renderMedDetail(); return; }
        if (el) el.textContent = fmtHM(crk.remainMs);
      }, 1000);
    }
  }

  /* ===== 달력 ===== */
  function renderCalendar() {
    app.className = '';
    var periodOn = isPeriodOn();
    var stats = periodOn ? cycleStats() : null;
    var periodSet = {};
    var spottingSet = {};
    if (periodOn) {
      getPeriodDays().forEach(function (k) { periodSet[k] = true; });
      getSpottingDays().forEach(function (k) { spottingSet[k] = true; });
    }
    // 이 달의 복용 기록 수
    var doseCount = {};
    getDoses().forEach(function (d) {
      var k = dateKey(d.ts);
      doseCount[k] = (doseCount[k] || 0) + 1;
    });

    var y = state.calY, m = state.calM;
    var first = new Date(y, m, 1);
    var startWd = first.getDay();
    var daysInMonth = new Date(y, m + 1, 0).getDate();
    var tk = todayKey();

    // 지금 보고 있는 달의 예측만 계산한다 (몇 년 뒤로 넘겨도 비지 않는다)
    var marks = cycleMarks(stats,
      y + '-' + pad2(m + 1) + '-01',
      y + '-' + pad2(m + 1) + '-' + pad2(daysInMonth));
    var predSet = marks.pred, ovulSet = marks.ovul, fertileSet = marks.fertile;

    var html =
      '<header class="screen-head">' +
        '<h1>달력</h1>' +
        '<p class="sub">날짜를 누르면 그날의 기록을 볼 수 있어요</p>' +
      '</header>';

    // 생리 화면(기록 목록·추가·예측)으로 가는 버튼
    if (periodOn) {
      var ciText;
      if (stats && stats.avgCycle) {
        var dd = diffDays(tk, stats.nextStart);
        var ddLabel = dd > 0 ? 'D-' + dd : (dd === 0 ? '오늘' : dd * -1 + '일 지남');
        ciText = '다음 생리 예정일 ' + esc(fmtKeyShort(stats.nextStart).replace(' · 오늘', '')) + ' (' + ddLabel + ')';
      } else {
        ciText = '생리 기록 · 예측 보기';
      }
      html += '<button class="cycle-info" id="open-period"><span class="dot"></span>' +
        ciText + '<span class="ci-arrow">›</span></button>';
    }

    html += '<div class="card">' +
      '<div class="cal-head">' +
        '<button id="cal-prev" aria-label="이전 달">‹</button>' +
        '<div class="cal-title">' + y + '년 ' + (m + 1) + '월</div>' +
        '<button id="cal-next" aria-label="다음 달">›</button>' +
      '</div>' +
      '<div class="cal-grid">';

    ['일', '월', '화', '수', '목', '금', '토'].forEach(function (w) {
      html += '<div class="cal-wd">' + w + '</div>';
    });
    for (var b = 0; b < startWd; b++) html += '<button class="cal-day" disabled></button>';
    for (var day = 1; day <= daysInMonth; day++) {
      var k = y + '-' + pad2(m + 1) + '-' + pad2(day);
      var cls = 'cal-day';
      if (k === tk) cls += ' today';
      if (periodSet[k]) cls += ' period';
      else if (spottingSet[k]) cls += ' spotting';
      else if (predSet[k]) cls += ' pred';
      else if (ovulSet[k]) cls += ' ovul';
      else if (fertileSet[k]) cls += ' fertile';
      if (doseCount[k]) cls += ' dosed'; // 약 먹은 날 — 얇은 회색 테두리
      if (k === state.selKey) cls += ' sel';
      html += '<button class="' + cls + '" data-day="' + k + '">' + day +
        (doseCount[k] ? '<span class="cal-cnt">' + (doseCount[k] > 9 ? '9+' : doseCount[k]) + '</span>' : '') +
        '</button>';
    }
    html += '</div>';
    var hasSpotting = Object.keys(spottingSet).length > 0;
    var hasPeriod = Object.keys(periodSet).length > 0;
    var hasDose = Object.keys(doseCount).length > 0;
    var showPeriodLegend = periodOn && (hasPeriod || hasSpotting || (stats && stats.avgCycle));
    if (hasDose || showPeriodLegend) {
      var legend = '<div class="cal-legend">';
      if (hasDose) legend += '<span><i class="lg dosed"></i>약 먹은 날</span>';
      if (showPeriodLegend) {
        legend += '<span><i class="lg period"></i>생리</span>';
        if (hasSpotting) legend += '<span><i class="lg spotting"></i>부정출혈</span>';
        if (stats && stats.avgCycle) {
          legend += '<span><i class="lg pred"></i>예정</span>' +
            '<span><i class="lg fertile"></i>가임기</span>' +
            '<span><i class="lg ovul"></i>배란</span>';
        }
      }
      html += legend + '</div>';
    }
    html += '</div>';

    html += dayPanelHtml(state.selKey, periodOn, periodSet, spottingSet);
    html += bottomNavHtml('calendar');
    app.innerHTML = html;

    document.getElementById('cal-prev').addEventListener('click', function () {
      state.calM--;
      if (state.calM < 0) { state.calM = 11; state.calY--; }
      state.calDoseAdd = false;
      renderCalendar();
    });
    document.getElementById('cal-next').addEventListener('click', function () {
      state.calM++;
      if (state.calM > 11) { state.calM = 0; state.calY++; }
      state.calDoseAdd = false;
      renderCalendar();
    });
    app.querySelectorAll('[data-day]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.selKey = btn.getAttribute('data-day');
        state.timeEdit = null;
        state.calDoseAdd = false;  // 다른 날짜를 고르면 열어둔 폼은 닫는다
        renderCalendar();
      });
    });
    var openPeriod = document.getElementById('open-period');
    if (openPeriod) {
      openPeriod.addEventListener('click', function () { go('period'); });
    }
    bindDayPanel();
    bindBottomNav();
  }

  function dayPanelHtml(key, periodOn, periodSet, spottingSet) {
    spottingSet = spottingSet || {};
    var meds = getMeds();
    var medMap = {};
    meds.forEach(function (mm) { medMap[mm.id] = mm; });

    var doses = getDoses().filter(function (d) { return dateKey(d.ts) === key; })
      .sort(function (a, b) { return a.ts - b.ts; });

    var html = '<section class="card day-panel">' +
      '<div class="dp-head">' +
        '<div class="dp-title">' + esc(fmtKeyShort(key)) + '</div>' +
        (periodOn
          ? '<div class="dp-toggles">' +
              '<button class="period-toggle' + (periodSet[key] ? ' on' : '') + '" data-period-toggle>' +
                (periodSet[key] ? '생리 지우기' : '+ 생리') + '</button>' +
              '<button class="period-toggle spot' + (spottingSet[key] ? ' on' : '') + '" data-spotting-toggle>' +
                (spottingSet[key] ? '부정출혈 지우기' : '+ 부정출혈') + '</button>' +
            '</div>'
          : '') +
      '</div>';

    if (!doses.length) {
      html += '<p class="dp-empty">이날 복용 기록이 없어요.</p>';
    } else {
      doses.forEach(function (d) {
        var med = medMap[d.medId];
        var editing = state.timeEdit && state.timeEdit.kind === 'dose' && state.timeEdit.id === d.id;
        if (editing) {
          html +=
            '<div class="time-edit">' +
              '<input type="time" id="te-input" value="' + timeInputValue(d.ts) + '">' +
              '<button class="pill-btn" data-dp-save="' + esc(d.id) + '">저장</button>' +
              '<button class="text-btn" data-dp-cancel>닫기</button>' +
            '</div>';
        } else {
          // 밀면 수정·삭제가 드러나는 스와이프 행 (복용 내역과 동일 패턴)
          html +=
            '<div class="swipe-wrap row-swipe">' +
              '<div class="swipe-actions">' +
                '<button class="sw-act edit" data-dp-edit="' + esc(d.id) + '">수정</button>' +
                '<button class="sw-act del" data-dp-del="' + esc(d.id) + '">삭제</button>' +
              '</div>' +
              '<div class="dose-row swipe-content">' +
                '<span class="d-name">' + esc(med ? med.name : '삭제된 약') + '</span>' +
                '<span class="dp-right"><span class="d-time">' + esc(fmtTimeKoMin(d.ts)) + '</span>' +
                  '<span class="d-swipe-hint">' + ICON.chevronL + '</span></span>' +
              '</div>' +
            '</div>';
        }
      });
    }

    // 이 날짜로 복용 기록 추가 — 미래 날짜엔 버튼을 아예 두지 않는다
    // (눌리지 않는 버튼을 보여주지 않기 위해)
    if (meds.length && key <= todayKey()) {
      if (state.calDoseAdd) {
        var optHtml = meds.map(function (mm) {
          return '<li data-med="' + esc(mm.id) + '">' + esc(mm.name) + '</li>';
        }).join('');
        html +=
          '<div class="dp-add">' +
            // 라벨을 왼쪽에 두고 입력칸이 남은 폭을 다 쓰게 한다 (약 이름이 잘리지 않도록)
            // select를 쓰면 iOS가 하단에 자기 휠을 띄워 앱과 따로 논다 —
            // 약 이름 칸과 같은 방식으로 목록을 직접 그린다
            '<div class="form-field dp-row"><label>약</label>' +
              '<div class="combo dp-combo" id="cda-combo">' +
                '<button type="button" class="combo-btn" id="cda-btn" data-med="' + esc(meds[0].id) + '">' +
                  '<span id="cda-name">' + esc(meds[0].name) + '</span>' +
                '</button>' +
                '<span class="combo-caret">' + ICON.chevron + '</span>' +
                '<ul class="combo-list" id="cda-list" hidden>' + optHtml + '</ul>' +
              '</div></div>' +
            '<div class="form-field dp-row"><label for="cda-time">시각</label>' +
              '<span class="in-wrap">' +
                '<input id="cda-time" type="time" value="' + timeInputValue(Date.now()) + '">' +
                // 사파리는 시각 입력에 아이콘을 그려주지 않는다
                '<span class="in-ico">' + ICON.clock + '</span>' +
              '</span></div>' +
            '<p class="form-error" id="cda-error"></p>' +
            '<div class="form-actions">' +
              '<button class="pill-btn secondary" id="cda-cancel">취소</button>' +
              '<button class="pill-btn" id="cda-save">기록 추가</button>' +
            '</div>' +
          '</div>';
      } else {
        html += '<button class="text-btn dp-add-btn" id="cal-dose-add">+ 복용 기록 추가</button>';
      }
    }

    html += '</section>';
    return html;
  }

  function bindDayPanel() {
    var toggle = app.querySelector('[data-period-toggle]');
    if (toggle) {
      toggle.addEventListener('click', function () {
        togglePeriodDay(state.selKey);
        renderCalendar();
      });
    }
    var spotToggle = app.querySelector('[data-spotting-toggle]');
    if (spotToggle) {
      spotToggle.addEventListener('click', function () {
        toggleSpottingDay(state.selKey);
        renderCalendar();
      });
    }
    var calAdd = document.getElementById('cal-dose-add');
    if (calAdd) {
      calAdd.addEventListener('click', function () {
        state.calDoseAdd = true;
        state.timeEdit = null;
        renderCalendar();
      });
    }
    var cdaCancel = document.getElementById('cda-cancel');
    if (cdaCancel) {
      cdaCancel.addEventListener('click', function () {
        state.calDoseAdd = false;
        renderCalendar();
      });
    }
    // 약 고르기 — 직접 그린 목록 (iOS 기본 휠을 띄우지 않으려고 select를 쓰지 않는다)
    var cdaBtn = document.getElementById('cda-btn');
    var cdaList = document.getElementById('cda-list');
    if (cdaBtn && cdaList) {
      var caret = app.querySelector('#cda-combo .combo-caret');
      function toggleCdaList(e) {
        e.preventDefault();
        cdaList.hidden = !cdaList.hidden;
      }
      cdaBtn.addEventListener('click', toggleCdaList);
      if (caret) caret.addEventListener('click', toggleCdaList);
      cdaList.addEventListener('click', function (e) {
        var li = e.target.closest('[data-med]');
        if (!li) return;
        cdaBtn.setAttribute('data-med', li.getAttribute('data-med'));
        document.getElementById('cda-name').textContent = li.textContent;
        cdaList.hidden = true;
      });
      document.addEventListener('click', function (e) {
        // 폼이 닫히면 #cda-combo도 사라지므로 이 핸들러는 그냥 통과한다
        if (document.getElementById('cda-combo') && !e.target.closest('#cda-combo')) {
          cdaList.hidden = true;
        }
      });
    }

    var cdaSave = document.getElementById('cda-save');
    if (cdaSave) {
      cdaSave.addEventListener('click', function () {
        var medId = cdaBtn ? cdaBtn.getAttribute('data-med') : '';
        var timeVal = document.getElementById('cda-time').value;
        var errEl = document.getElementById('cda-error');
        function fail(msg) { errEl.textContent = msg; errEl.style.display = 'block'; }
        if (!medId) { fail('약을 선택해 주세요.'); return; }
        if (!timeVal) { fail('시각을 입력해 주세요.'); return; }
        var ts = combineDateTime(state.selKey, timeVal);
        if (ts > Date.now()) { fail('미래 시각으로는 기록할 수 없어요.'); return; }
        addDoseAt(medId, ts);
        state.calDoseAdd = false;
        renderCalendar();
      });
    }

    app.querySelectorAll('.day-panel .row-swipe').forEach(function (wrap) { attachSwipe(wrap, 140, null, true); });
    app.querySelectorAll('[data-dp-edit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.timeEdit = { kind: 'dose', id: btn.getAttribute('data-dp-edit') };
        renderCalendar();
      });
    });
    app.querySelectorAll('[data-dp-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        removeDose(btn.getAttribute('data-dp-del'));
        renderCalendar();
      });
    });
    app.querySelectorAll('[data-dp-save]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var val = document.getElementById('te-input').value;
        if (val && !setDoseTime(btn.getAttribute('data-dp-save'), val)) {
          window.alert('지금보다 미래 시각으로는 저장할 수 없어요.');
          return;
        }
        state.timeEdit = null;
        renderCalendar();
      });
    });
    app.querySelectorAll('[data-dp-cancel]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.timeEdit = null;
        renderCalendar();
      });
    });
  }

  /* ===== 생리 주기 화면 (달력에서 진입) ===== */
  function renderPeriod() {
    app.className = 'no-nav';
    var stats = cycleStats();
    var eps = stats ? stats.episodes : [];
    var tk = todayKey();

    var html =
      '<div class="back-head">' +
        '<button id="back" aria-label="뒤로">←</button>' +
        '<h1>생리 주기</h1>' +
      '</div>';

    // 예측 요약
    if (stats && stats.avgCycle) {
      var dd = diffDays(tk, stats.nextStart);
      var ddLabel = dd > 0 ? 'D-' + dd : (dd === 0 ? '오늘' : dd * -1 + '일 지남');
      var ovDd = diffDays(tk, stats.ovulation);
      var ovLabel = ovDd > 0 ? 'D-' + ovDd : (ovDd === 0 ? '오늘' : ovDd * -1 + '일 지남');
      var stripPrefix = function (key) {
        return esc(fmtKeyShort(key).replace(' · 오늘', '').replace(/^\d+월 /, function (m) { return m; }));
      };
      html +=
        '<div class="card">' +
          '<div class="detail-stats">' +
            '<div class="ds-item"><div class="ds-num">' + stats.avgCycle + '일</div><div class="ds-label">' +
              (stats.estimated ? '설정 주기' : '평균 주기') + '</div></div>' +
            '<div class="ds-item"><div class="ds-num">' + stats.avgLen + '일</div><div class="ds-label">' +
              (stats.estimated ? '설정 기간' : '평균 기간') + '</div></div>' +
          '</div>' +
          '<div class="ovul-box">' +
            '<div class="ovul-row"><span class="ovul-dot np"></span><span class="ovul-label">다음 예정일</span>' +
              '<b>' + stripPrefix(stats.nextStart) + '</b><span class="ovul-dd">' + ddLabel + '</span></div>' +
            '<div class="ovul-row"><span class="ovul-dot ov"></span><span class="ovul-label">배란 예정일</span>' +
              '<b>' + stripPrefix(stats.ovulation) + '</b><span class="ovul-dd">' + ovLabel + '</span></div>' +
            '<div class="ovul-row"><span class="ovul-dot fe"></span><span class="ovul-label">가임기</span>' +
              '<b>' + stripPrefix(stats.fertileStart) + ' ~ ' + stripPrefix(stats.fertileEnd) + '</b></div>' +
          '</div>' +
          '<p class="ovul-note">' +
            (stats.estimated
              ? '기록이 한 번뿐이라 <b>설정한 주기 ' + stats.avgCycle + '일</b>로 계산한 예상이에요. ' +
                '다음 생리를 기록하면 실제 간격으로 바뀝니다.'
              : '최근 기록 평균으로 계산한 <b>예측</b>이에요.') +
            ' 배란·가임기는 추정치이니 피임·임신 계획의 근거로 삼지 마세요.</p>' +
        '</div>';
    } else {
      html +=
        '<div class="cycle-info"><span class="dot"></span>생리를 한 번 기록하면 다음 예정일을 계산해요</div>';
    }

    // 기록 추가/수정 — 시작일 + 기간(일)만 입력, 종료일은 자동 계산
    var editing = !!state.periodEdit;
    var curKind = editing ? (state.periodEdit.kind || 'period') : 'period';
    if (state.periodAdd || editing) {
      var lenSum = 0; eps.forEach(function (e) { lenSum += diffDays(e.start, e.end) + 1; });
      var defaultLen = eps.length ? Math.max(1, Math.round(lenSum / eps.length)) : 5;
      var startVal = editing ? state.periodEdit.start : tk;
      var lenVal = editing ? (diffDays(state.periodEdit.start, state.periodEdit.end) + 1) : defaultLen;
      html +=
        '<div class="card">' +
          '<div class="form-field"><label>기록 종류</label>' +
            '<div class="seg p-kind-seg" id="p-kind">' +
              '<button type="button" data-kind="period" class="' + (curKind === 'period' ? 'active' : '') + '">생리</button>' +
              '<button type="button" data-kind="spotting" class="' + (curKind === 'spotting' ? 'active' : '') + '">부정출혈</button>' +
            '</div>' +
          '</div>' +
          '<div class="form-row">' +
            '<div class="form-field"><label for="p-start">시작일</label>' +
              '<input id="p-start" type="date" max="' + tk + '" value="' + startVal + '"></div>' +
            '<div class="form-field"><label for="p-len">기간(일)</label>' +
              '<input id="p-len" type="number" min="1" max="14" inputmode="numeric" value="' + lenVal + '"></div>' +
          '</div>' +
          '<p class="form-hint">시작일과 기간만 넣으면 <b>종료일은 자동</b>이에요. <span id="p-endpreview" class="end-preview"></span></p>' +
          '<p class="form-error" id="p-error"></p>' +
          '<div class="form-actions">' +
            '<button class="pill-btn secondary" id="p-cancel">취소</button>' +
            '<button class="pill-btn" id="p-save">' + (editing ? '수정 저장' : '저장') + '</button>' +
          '</div>' +
        '</div>';
    } else {
      html += '<button class="pill-btn secondary" id="p-add">+ 지난 기록 추가 (생리·부정출혈)</button>';
    }

    // 기록 목록 — 생리(예측 대상) + 부정출혈(별도)을 합쳐 최근순. 박스당 하나, 밀면 수정·삭제
    var rows = [];
    eps.forEach(function (ep, i) {
      var len = diffDays(ep.start, ep.end) + 1;
      var cycleTxt = i > 0 ? '주기 ' + diffDays(eps[i - 1].start, ep.start) + '일' : '';
      rows.push({ kind: 'period', start: ep.start, end: ep.end, meta: len + '일간' + (cycleTxt ? ' · ' + cycleTxt : '') });
    });
    spottingEpisodes().forEach(function (ep) {
      var len = diffDays(ep.start, ep.end) + 1;
      rows.push({ kind: 'spotting', start: ep.start, end: ep.end, meta: len + '일간' });
    });
    rows.sort(function (a, b) { return a.start < b.start ? 1 : (a.start > b.start ? -1 : 0); });

    // 종류별로 모아 보기 (전체 / 생리 / 부정출혈)
    var nPeriod = 0, nSpot = 0;
    rows.forEach(function (r) { if (r.kind === 'spotting') nSpot++; else nPeriod++; });
    var filter = state.periodFilter || 'all';
    var shown = filter === 'all' ? rows : rows.filter(function (r) { return r.kind === filter; });

    html += '<h2 class="section-title">기록 (' + shown.length + '개)</h2>';
    if (rows.length) {
      var fBtn = function (key, label, n, cls) {
        return '<button class="pf-chip' + (cls ? ' ' + cls : '') + (filter === key ? ' active' : '') +
          '" data-pfilter="' + key + '">' + label + '<span class="pf-n">' + n + '</span></button>';
      };
      html += '<div class="pf-row">' +
        fBtn('all', '전체', rows.length, '') +
        fBtn('period', '생리', nPeriod, 'period') +
        fBtn('spotting', '부정출혈', nSpot, 'spot') +
      '</div>';
    }
    if (!rows.length) {
      html += '<div class="empty">아직 기록이 없어요.<br>달력에서 날짜를 누르거나 위 버튼으로 추가해 주세요.</div>';
    } else if (!shown.length) {
      html += '<div class="empty">' + (filter === 'spotting' ? '부정출혈' : '생리') + ' 기록이 아직 없어요.</div>';
    } else {
      shown.forEach(function (r) {
        var startLabel = esc(fmtKeyShort(r.start).replace(' · 오늘', ''));
        var badge = r.kind === 'spotting'
          ? '<span class="ep-badge spotting">부정출혈</span>'
          : '<span class="ep-badge period">생리</span>';
        var key = r.kind + '|' + r.start + '|' + r.end;
        html +=
          '<div class="swipe-wrap ep-wrap">' +
            '<div class="ep-actions">' +
              '<button class="ep-act edit" data-ep-edit="' + key + '">수정</button>' +
              '<button class="ep-act del" data-ep-del="' + key + '">삭제</button>' +
            '</div>' +
            '<section class="card ep-card swipe-content" role="button" tabindex="0">' +
              '<div class="ep-main">' +
                '<div class="ep-range">' + startLabel + ' ' + badge + '</div>' +
                '<div class="ep-meta">' + r.meta + '</div>' +
              '</div>' +
              '<span class="d-swipe-hint">' + ICON.chevronL + '</span>' +
            '</section>' +
          '</div>';
      });
    }

    app.innerHTML = html;

    document.getElementById('back').addEventListener('click', function () { go('calendar'); });

    // 기록 종류 필터 (전체/생리/부정출혈) — 보기만 바꿈, 데이터엔 영향 없음
    [].forEach.call(app.querySelectorAll('[data-pfilter]'), function (b) {
      b.addEventListener('click', function () {
        state.periodFilter = b.getAttribute('data-pfilter');
        renderPeriod();
      });
    });

    var addBtn = document.getElementById('p-add');
    if (addBtn) {
      addBtn.addEventListener('click', function () {
        state.periodAdd = true; state.periodEdit = null;
        renderPeriod();
      });
    }
    var saveBtn = document.getElementById('p-save');
    if (saveBtn) {
      var startEl = document.getElementById('p-start');
      var lenEl = document.getElementById('p-len');
      var prevEl = document.getElementById('p-endpreview');
      var calcEnd = function () {
        var st = startEl.value; var n = parseInt(lenEl.value, 10);
        if (!st || !n || n < 1) return null;
        return addDays(st, n - 1); // 진행 중인 주기는 종료일이 미래여도 기간 그대로 인정
      };
      var updatePreview = function () {
        var e = calcEnd();
        prevEl.textContent = e ? '종료일 ' + fmtKeyShort(e).replace(' · 오늘', '') : '';
      };
      updatePreview();
      startEl.addEventListener('change', updatePreview);
      lenEl.addEventListener('input', updatePreview);
      // 생리 / 부정출혈 선택
      app.querySelectorAll('#p-kind button').forEach(function (kb) {
        kb.addEventListener('click', function () {
          curKind = kb.getAttribute('data-kind');
          app.querySelectorAll('#p-kind button').forEach(function (b) {
            b.classList.toggle('active', b.getAttribute('data-kind') === curKind);
          });
        });
      });
      document.getElementById('p-cancel').addEventListener('click', function () {
        state.periodAdd = false; state.periodEdit = null;
        renderPeriod();
      });
      saveBtn.addEventListener('click', function () {
        var start = startEl.value;
        var n = parseInt(lenEl.value, 10);
        var errEl = document.getElementById('p-error');
        function fail(msg) { errEl.textContent = msg; errEl.style.display = 'block'; }
        if (!start) { fail('시작일을 선택해 주세요.'); return; }
        if (start > tk) { fail('미래 날짜는 기록할 수 없어요.'); return; }
        if (!n || n < 1) { fail('기간(일)을 1 이상으로 입력해 주세요.'); return; }
        if (n > 14) { fail('기간은 최대 14일까지 입력할 수 있어요.'); return; }
        // 시작일은 오늘 이전이어야 하지만, 진행 중인 주기는 종료일이 미래여도 기간을 그대로 인정
        var end = addDays(start, n - 1);
        // 수정이면 원래 종류의 기록을 먼저 지우고(종류 바꿔도 정상 이동), 선택한 종류로 추가
        if (state.periodEdit) {
          if ((state.periodEdit.kind || 'period') === 'spotting') removeSpottingRange(state.periodEdit.start, state.periodEdit.end);
          else removePeriodRange(state.periodEdit.start, state.periodEdit.end);
        }
        if (curKind === 'spotting') addSpottingRange(start, end);
        else addPeriodRange(start, end);
        state.periodAdd = false; state.periodEdit = null;
        renderPeriod();
      });
    }
    // 밀면 카드 뒤에서 수정·삭제 버튼이 함께 드러남 (홈 카드식 스와이프)
    app.querySelectorAll('.ep-wrap').forEach(function (wrap) {
      attachSwipe(wrap, 152, null, false);
    });
    app.querySelectorAll('[data-ep-edit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var p = btn.getAttribute('data-ep-edit').split('|'); // kind|start|end
        state.periodEdit = { kind: p[0], start: p[1], end: p[2] };
        state.periodAdd = false;
        renderPeriod();
      });
    });
    app.querySelectorAll('[data-ep-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var p = btn.getAttribute('data-ep-del').split('|'); // kind|start|end
        var label = p[0] === 'spotting' ? '부정출혈' : '생리';
        if (window.confirm('이 ' + label + ' 기록을 삭제할까요?')) {
          if (p[0] === 'spotting') removeSpottingRange(p[1], p[2]);
          else removePeriodRange(p[1], p[2]);
          state.periodEdit = null;
          renderPeriod();
        }
      });
    });
  }

  /* ===== 설정 ===== */
  // 설정의 '업데이트 확인' — 새 버전이 있으면 서비스워커가 바뀌며 자동으로 새로고침된다
  function forceUpdate(done) {
    if (typeof swReg === 'undefined' || !swReg || !swReg.update) { done(false); return; }
    try {
      swReg.update().then(function () { done(true); }).catch(function () { done(false); });
    } catch (e) { done(false); }
  }

  /* ===== 약 관리 레이어 팝업 ===== */
  var sheetEl = null;      // 떠 있는 팝업 요소
  var mmFilter = 'all';    // 목록 필터: all | home | fav | alarm
  var mmName = null;       // '약 정보'에서 보고 있는 약 이름

  function closeSheet() {
    if (sheetEl && sheetEl.parentNode) sheetEl.parentNode.removeChild(sheetEl);
    sheetEl = null;
    mmName = null;
  }
  function showSheet(inner, bind) {
    if (!sheetEl) {
      sheetEl = document.createElement('div');
      sheetEl.className = 'sheet-overlay';
      document.body.appendChild(sheetEl);
      // 배경을 탭하면 닫되, 시각 피커를 조작하는 탭까지 닫히지 않도록 조건을 좁힌다
      var downOnBackdrop = false;
      sheetEl.addEventListener('pointerdown', function (e) { downOnBackdrop = (e.target === sheetEl); });
      sheetEl.addEventListener('click', function (e) {
        var wasDown = downOnBackdrop;
        downOnBackdrop = false;
        if (e.target !== sheetEl || !wasDown) return;
        var tm = document.getElementById('mi-time');
        if (tm && document.activeElement === tm) { tm.blur(); return; }
        closeSheet();
      });
    }
    sheetEl.innerHTML = '<div class="sheet" role="dialog" aria-modal="true">' +
      '<div class="sheet-grab"></div>' + inner + '</div>';
    sheetEl.querySelectorAll('[data-sheet-close]').forEach(function (b) {
      b.addEventListener('click', closeSheet);
    });
    if (bind) bind();
  }

  // 알림 라벨에 쓸 짧은 시각 — '매일 21:00' / '내일 17:20'
  function alarmLabelText(med) {
    if (alarmMode(med) === 'daily') return '매일 ' + alarmTime(med);
    var due = nextDueFor(med);
    if (!due) return '기록 대기';
    var d = new Date(due), hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    var k = dateKey(due), t = todayKey();
    if (k === addDays(t, 1)) return '내일 ' + hm;
    if (k !== t) return fmtKeyShort(k).replace(' · 오늘', '') + ' ' + hm;
    return hm;
  }
  // 헤더에 한 줄로 들어갈 짧은 표기 — '21:00' / '내일 09:15' / '9/5 21:00'
  function fmtDueShort(ts) {
    var d = new Date(ts), hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    var k = dateKey(ts), t = todayKey();
    if (k === t) return hm;
    if (k === addDays(t, 1)) return '내일 ' + hm;
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
  }
  function medMetaText(med) {
    return med.type === 'check'
      ? '복용 체크' + (med.maxPerDay ? ' · 최대 ' + med.maxPerDay + med.unit : '')
      : '간격 ' + med.intervalHours + '시간 · 최대 ' + med.maxPerDay + med.unit;
  }

  function renderMedManager() {
    var all = medEntries();
    var counts = {
      all: all.length,
      home: all.filter(function (e) { return !!e.home; }).length,
      fav: all.filter(function (e) { return !!e.fav; }).length,
      alarm: all.filter(entryAlarmOn).length
    };
    if (mmFilter !== 'all' && !counts[mmFilter]) mmFilter = 'all';
    var list = all.filter(function (e) {
      if (mmFilter === 'home') return !!e.home;
      if (mmFilter === 'fav') return !!e.fav;
      if (mmFilter === 'alarm') return entryAlarmOn(e);
      return true;
    });

    function chip(key, label) {
      return '<button class="mchip' + (mmFilter === key ? ' active' : '') + '" data-mmf="' + key + '">' +
        label + '<span class="n">' + counts[key] + '</span></button>';
    }

    var html =
      '<div class="sheet-head"><h3>약 관리</h3>' +
        '<button class="sheet-btn" data-sheet-close aria-label="닫기">' + ICON.close + '</button></div>' +
      '<div class="mchips">' +
        chip('all', '전체') + chip('home', '홈') +
        chip('fav', ICON.star) + chip('alarm', ICON.bell) +
      '</div>' +
      '<div class="sheet-body">';

    if (!list.length) {
      html += '<p class="settings-note">여기에 해당하는 약이 없어요.</p>';
    }
    list.forEach(function (e) {
      var med = e.home || e.fav;
      var labs = '';
      if (e.fav) labs += '<span class="mm-lab star">' + ICON.star + '</span>';
      if (entryAlarmOn(e)) {
        labs += '<span class="mm-lab bell">' + ICON.bell + alarmLabelText(e.home) + '</span>';
      }
      html +=
        '<button class="mm-row" data-mm="' + esc(e.name) + '">' +
          '<span class="mm-txt">' +
            '<span class="mm-name">' + esc(e.name) + '</span>' +
            // 칩이 메타를 대체하면 즐겨찾기 약만 정보가 사라지고 행 높이도 제각각이 된다.
            // 칩과 메타를 같은 줄에 나란히 둬서 네 행 모두 같은 높이가 되게 한다.
            '<span class="mm-sub">' + labs +
              '<span class="mm-meta">' + medMetaText(med) + '</span>' +
            '</span>' +
          '</span>' +
          '<span class="mm-chev">' + ICON.chevronR + '</span>' +
        '</button>';
    });

    html += '<button class="mm-add" id="mm-add">+ 약 추가</button></div>';

    showSheet(html, function () {
      sheetEl.querySelectorAll('[data-mmf]').forEach(function (b) {
        b.addEventListener('click', function () {
          mmFilter = b.getAttribute('data-mmf');
          renderMedManager();
        });
      });
      sheetEl.querySelectorAll('[data-mm]').forEach(function (b) {
        b.addEventListener('click', function () {
          mmName = b.getAttribute('data-mm');
          renderMedInfo();
        });
      });
      document.getElementById('mm-add').addEventListener('click', function () {
        closeSheet();
        go('medForm', { favMode: true, returnTo: 'settings' });
      });
    });
  }

  var miSaved = false; // 방금 알림 시각을 바꿨는지 (다시 그린 뒤 '저장했어요'를 잠깐 보여줌)
  var saveTimer = null;
  // '저장했어요'를 잠깐 보여준다
  function flashSaved() {
    var el = document.getElementById('mi-save');
    if (!el) return;
    el.textContent = '저장했어요';
    el.className = 'mi-save ok';
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      var cur = document.getElementById('mi-save');
      if (cur) { cur.textContent = '자동 저장'; cur.className = 'mi-save'; }
      saveTimer = null;
    }, 2000);
  }
  // 시각만 바뀐 경우 — 팝업을 다시 그리지 않고 '다음 알림'과 저장 표시만 고친다
  function refreshAlarmBits(medId) {
    var med = medById(medId);
    var due = med ? nextDueFor(med) : null;
    var when = sheetEl && sheetEl.querySelector('.mi-when');
    if (when && due) when.innerHTML = ICON.clock + esc(fmtDueShort(due));
    flashSaved();
  }
  function renderMedInfo() {
    var e = entryByName(mmName);
    if (!e) { renderMedManager(); return; }
    var med = e.home || e.fav;
    var aOn = entryAlarmOn(e), mode = e.home ? alarmMode(e.home) : 'interval';

    function trow(key, title, desc, on, locked) {
      return '<button class="mi-row' + (locked ? ' off' : '') + '" data-mi="' + key + '"' +
          (locked ? ' data-locked="1"' : '') + '>' +
        '<span><span class="mi-t">' + title + '</span>' +
          (desc ? '<span class="mi-d">' + desc + '</span>' : '') + '</span>' +
        '<span class="switch' + (on ? ' on' : '') + '"></span></button>';
    }

    // 설명 줄이 비면 이 행만 높이가 낮아져 토글이 어긋나 보인다 — 평상시 문구도 꼭 둔다
    var alarmDesc = !e.home ? '홈에 올려야 켤 수 있어요'
      : (!notifOn() ? '설정에서 알림 받기를 먼저 켜주세요' : '복용 시각이 되면 알려드려요');
    var LOCK = {
      alarm: !e.home
        ? ['알림을 켤 수 없어요',
           '<b>홈에 없는 약</b>이라 먹은 기록을 남길 수가 없어요. 기록이 없으면 언제 알릴지 계산할 수 없어서 알림도 못 켭니다.<br><br>' +
           '위의 <b>홈에 표시</b>를 먼저 켜주세요.']
        : ['알림 받기가 꺼져 있어요',
           '이 기기에서 알림을 아직 안 켜셨어요.<br><br>' +
           '<b>설정 &gt; 복약 알림 &gt; 알림 받기</b>를 먼저 켜시면, 여기서 약마다 알림을 정할 수 있어요.'],
      fav: ['즐겨찾기를 끌 수 없어요',
            '홈에도 없고 즐겨찾기에서도 빼면 목록에서 사라져요.<br><br>' +
            '지우시려면 아래 <b>삭제</b>를 눌러주세요.']
    };

    var html =
      '<div class="sheet-head">' +
        '<button class="sheet-btn" id="mi-back" aria-label="목록으로">' + ICON.chevronL + '</button>' +
        '<button class="sheet-btn" data-sheet-close aria-label="닫기">' + ICON.close + '</button></div>' +
      '<h3 class="mi-name">' + esc(e.name) + '</h3>' +
      '<p class="mi-meta">' + medMetaText(med) + '</p>' +
      '<div class="mi-card">' +
        trow('home', '홈에 표시',
          e.home ? '홈 화면에서 기록해요' : '켜면 예전 복용 이력이 그대로 이어져요', !!e.home, false) +
        trow('fav', ICON.star + '즐겨찾기', '약 추가할 때 맨 위에', !!e.fav, !e.home && !!e.fav) +
        trow('alarm', ICON.bell + '복약 알림', alarmDesc, aOn, !e.home || !notifOn());

    if (aOn) {
      var mDue = nextDueFor(e.home);
      html += '<div class="mi-opt">' +
        '<div class="mi-opthead">' +
          '<span class="mi-optlab">알림 시각' +
            '<span class="mi-save" id="mi-save">자동 저장</span></span>' +
          (mDue ? '<span class="mi-when">' + ICON.clock + esc(fmtDueShort(mDue)) + '</span>' : '') +
        '</div>' +
        '<div class="mi-optrow">' +
        '<div class="seg">' +
          '<button type="button" data-mimode="interval"' + (mode === 'interval' ? ' class="active"' : '') + '>간격 기준</button>' +
          '<button type="button" data-mimode="daily"' + (mode === 'daily' ? ' class="active"' : '') + '>매일 시각</button>' +
        '</div>' +
        (mode === 'daily'
          ? '<input type="time" id="mi-time" value="' + esc(alarmTime(e.home)) + '">' : '') +
        '</div>';
      html += (mDue ? '' : '<p class="mi-next">먹은 기록이 생기면 알림을 잡아요</p>') + '</div>';
    }

    html += '</div><div class="mi-act">' +
      (e.home ? '<button class="pill-btn secondary" id="mi-edit">이름·간격 수정</button>' : '') +
      '<button class="pill-btn secondary danger" id="mi-del">약 삭제</button></div>';

    showSheet(html, function () {
      document.getElementById('mi-back').addEventListener('click', function () {
        mmName = null;
        renderMedManager();
      });
      sheetEl.querySelectorAll('[data-mi]').forEach(function (b) {
        b.addEventListener('click', function () {
          var cur = entryByName(mmName);
          if (!cur) return;
          var key = b.getAttribute('data-mi');
          if (b.getAttribute('data-locked')) {
            if (LOCK[key]) showNote(LOCK[key][0], LOCK[key][1]);
            return;
          }
          if (key === 'home') setEntryHome(cur, !cur.home);
          else if (key === 'fav') toggleEntryFav(cur);
          else if (key === 'alarm' && cur.home) toggleMedNotif(cur.home.id);
          renderMedInfo();
          renderSettings();
        });
      });
      // 저장 버튼이 없어도 바뀐 걸 알 수 있게 잠깐 '저장했어요'를 띄운다
      if (miSaved) { miSaved = false; flashSaved(); }
      sheetEl.querySelectorAll('[data-mimode]').forEach(function (b) {
        b.addEventListener('click', function () {
          if (!e.home) return;
          patchMed(e.home.id, { alarmMode: b.getAttribute('data-mimode') });
          miSaved = true;
          renderMedInfo();
        });
      });
      var t = document.getElementById('mi-time');
      if (t) {
        // iOS 시각 피커는 시/분을 고를 때마다 change가 난다.
        // 그때 화면을 건드리면 피커가 닫히므로, 열려 있는 동안엔 값만 조용히 저장한다.
        function commitTime() {
          if (!/^\d{2}:\d{2}/.test(t.value)) return;
          patchMed(e.home.id, { alarmTime: t.value.slice(0, 5) });
          if (document.activeElement !== t) refreshAlarmBits(e.home.id);
        }
        t.addEventListener('change', commitTime);
        t.addEventListener('blur', commitTime);
      }
      var ed = document.getElementById('mi-edit');
      if (ed) {
        ed.addEventListener('click', function () {
          closeSheet();
          go('medForm', { editMedId: e.home.id, returnTo: 'settings' });
        });
      }
      document.getElementById('mi-del').addEventListener('click', function () {
        if (!window.confirm('"' + e.name + '"을(를) 삭제할까요?\n복용 이력은 남아있어요.')) return;
        deleteEntry(e);
        mmName = null;
        renderMedManager();
        renderSettings();
      });
    });
  }

  function renderSettings() {
    app.className = '';

    var html =
      '<header class="screen-head">' +
        '<h1>설정</h1>' +
        '<p class="sub">약 관리와 앱 환경을 설정해요</p>' +
      '</header>';

    function medMeta(med) {
      return med.type === 'check'
        ? '복용 체크' + (med.maxPerDay ? ' · 1일 최대 ' + med.maxPerDay + med.unit : '')
        : '최소 간격 ' + med.intervalHours + '시간 · 1일 최대 ' + med.maxPerDay + med.unit;
    }
    // 약 — 목록·즐겨찾기·약별 알림은 전부 '약 관리' 팝업 안에서 (설정이 길어지지 않도록)
    var mmAll = medEntries();
    var mmSum = [
      '홈 ' + mmAll.filter(function (e) { return !!e.home; }).length + '개',
      '즐겨찾기 ' + mmAll.filter(function (e) { return !!e.fav; }).length + '개',
      '알림 ' + mmAll.filter(entryAlarmOn).length + '개'
    ].join(' · ');
    html += '<div class="settings-group"><h2>약</h2>' +
      '<button class="link-row" id="open-medmgr">' +
        '<div><div class="m-title">약 관리</div><div class="m-desc">' + mmSum + '</div></div>' +
        '<span class="link-chev">' + ICON.chevronR + '</span>' +
      '</button></div>';

    // 화면 테마: 시스템 / 라이트 / 다크
    var curTheme = getTheme();
    function segBtn(v, label) {
      return '<button type="button" data-theme-set="' + v + '" class="' +
        (curTheme === v ? 'active' : '') + '">' + label + '</button>';
    }
    html += '<div class="settings-group"><h2>화면 테마</h2>' +
      '<div class="seg" id="theme-seg">' +
        segBtn('system', '시스템') + segBtn('light', '라이트') + segBtn('dark', '다크') +
      '</div>' +
    '</div>';

    // 생리주기: 기본 꺼짐 — 여기서 켜면 달력에 기록 기능이 나타남
    html += '<div class="settings-group"><h2>달력</h2>' +
      '<button class="toggle-row" id="period-toggle">' +
        '<div><div class="m-title">생리주기 기능</div>' +
        '<div class="m-desc">달력에서 생리 기록·예측 사용</div></div>' +
        '<span class="switch' + (isPeriodOn() ? ' on' : '') + '"></span>' +
      '</button>';
    // 기록이 1번뿐일 때 예측에 쓰는 값. 2번 이상 쌓이면 실제 간격이 이 값을 대신한다.
    if (isPeriodOn()) {
      html +=
        '<div class="toggle-row num-row">' +
          '<div><div class="m-title">평균 주기</div>' +
          '<div class="m-desc">기록이 쌓이기 전까지 쓰는 값</div></div>' +
          '<span class="num-field"><input id="cycle-len" type="number" inputmode="numeric" ' +
            'min="' + CYCLE_MIN + '" max="' + CYCLE_MAX + '" value="' + cycleLen() + '"><i>일</i></span>' +
        '</div>' +
        '<div class="toggle-row num-row">' +
          '<div><div class="m-title">생리 기간</div>' +
          '<div class="m-desc">며칠 동안 이어지는지</div></div>' +
          '<span class="num-field"><input id="period-len" type="number" inputmode="numeric" ' +
            'min="' + PLEN_MIN + '" max="' + PLEN_MAX + '" value="' + periodLenSet() + '"><i>일</i></span>' +
        '</div>';
    }
    html += '</div>';

    // 복약 알림 — 이 기기 전용 설정. 서버가 '다음 복용 시각'에 맞춰 푸시를 보낸다.
    var nOn = notifOn(), nBlocked = isIOS() && !isStandalone();
    html += '<div class="settings-group"><h2>복약 알림' + helpBtn('notif') + '</h2>';
    if (!pushSupported()) {
      html += '<p class="settings-note">이 브라우저에선 알림을 쓸 수 없어요.</p>';
    } else {
      html +=
        '<button class="toggle-row" id="notif-toggle"' + (nBlocked ? ' disabled' : '') + '>' +
          '<div><div class="m-title">알림 받기</div>' +
          '<div class="m-desc">' + (nBlocked
            ? '홈 화면에 추가한 앱에서만 켤 수 있어요'
            : (nOn ? '다음 복용 시각이 되면 알려줘요' : '이 기기에서 알림을 받아요')) + '</div></div>' +
          '<span class="switch' + (nOn ? ' on' : '') + '"></span>' +
        '</button>';
      html += '<p class="settings-status" id="notif-status"></p>';
    }
    html += '</div>';

    html += '<div class="settings-group"><h2>데이터 백업' + helpBtn('backup') + '</h2>' +
      '<div class="backup-actions">' +
        '<button class="pill-btn secondary" id="export-data">' + ICON.download + '내보내기</button>' +
        '<button class="pill-btn secondary" id="import-data">' + ICON.upload + '불러오기</button>' +
      '</div>' +
      '<input type="file" id="import-file" accept="application/json,.json" hidden>' +
    '</div>';

    // 클라우드 백업 — 로컬이 원본, 클라우드는 사본. 새 기기는 꺼짐으로 시작.
    var cOn = cloudOn(), cKey = cloudKey(), cAt = storage.get(KEY.cloudAt, 0);
    html += '<div class="settings-group"><h2>클라우드 백업' + helpBtn('cloud') + '</h2>' +
      '<button class="toggle-row" id="cloud-toggle">' +
        '<div><div class="m-title">자동 백업</div>' +
        '<div class="m-desc">' + (cOn
          ? (cAt ? '마지막 백업 ' + esc(fmtDateLong(cAt)) + ' ' + esc(fmtTimeKoMin(cAt)) : '켜짐 · 아직 백업 전')
          : '기록이 이 기기에만 있어요') + '</div></div>' +
        '<span class="switch' + (cOn ? ' on' : '') + '"></span>' +
      '</button>' +
      (cOn && cKey
        ? '<div class="code-box"><div class="code-label">복구 코드</div>' +
            '<div class="code-val" id="cloud-code">' + esc(cKey) + '</div>' +
            '<button class="text-btn" id="cloud-copy">복사</button></div>' +
          '<div class="backup-actions">' +
            '<button class="pill-btn secondary" id="cloud-push">지금 백업</button>' +
            '<button class="pill-btn secondary" id="cloud-restore">코드로 복원</button>' +
          '</div>'
        : '<div class="backup-actions">' +
            '<button class="pill-btn secondary" id="cloud-restore">코드로 복원</button>' +
          '</div>') +
      '<p class="settings-status" id="cloud-status"></p>' +
    '</div>';

    html +=
      '<p class="settings-note">이 앱은 등록한 간격·최대치·날짜로 계산만 해요. 복약 지도는 의사·약사와 상담하세요.<br>' +
      '<button class="app-ver" id="app-update">버전 ' + APP_VERSION + ' · 업데이트 확인</button></p>';

    html += bottomNavHtml('settings');
    app.innerHTML = html;

    bindBottomNav();
    bindHelp();

    app.querySelectorAll('[data-theme-set]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        storage.set(KEY.theme, btn.getAttribute('data-theme-set'));
        applyTheme();
        renderSettings();
      });
    });
    document.getElementById('period-toggle').addEventListener('click', function () {
      storage.set(KEY.periodOn, !isPeriodOn());
      renderSettings();
    });

    // 주기·기간 값 — 입력에서 손을 뗄 때 저장한다 (타이핑 도중에 다시 그리면 커서가 튄다)
    function bindNum(id, key, lo, hi, dflt) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('change', function () {
        var v = clampNum(el.value, lo, hi, dflt);
        el.value = v;             // 범위를 벗어난 입력은 눈에도 바로잡아 보여준다
        storage.set(key, v);      // storage.set이 변경 시각 기록과 백업 예약까지 맡는다
      });
    }
    bindNum('cycle-len', KEY.cycleLen, CYCLE_MIN, CYCLE_MAX, DEF_CYCLE);
    bindNum('period-len', KEY.periodLen, PLEN_MIN, PLEN_MAX, DEF_PLEN);

    var notifToggle = document.getElementById('notif-toggle');
    if (notifToggle) {
      notifToggle.addEventListener('click', function () {
        var st = document.getElementById('notif-status');
        if (notifOn()) {
          disableNotif(function () { renderSettings(); });
          return;
        }
        notifToggle.disabled = true;
        if (st) st.textContent = '알림을 켜는 중…';
        enableNotif(function (ok, msg) {
          renderSettings();
          var st2 = document.getElementById('notif-status');
          if (st2 && !ok) st2.textContent = msg;
        });
      });
    }
    var updBtn = document.getElementById('app-update');
    if (updBtn) {
      updBtn.addEventListener('click', function () {
        updBtn.textContent = '확인 중…';
        forceUpdate(function (ok) {
          setTimeout(function () {
            var el = document.getElementById('app-update');
            if (!el) return; // 새 버전이 잡히면 자동 새로고침되므로 여기까지 안 온다
            el.textContent = '버전 ' + APP_VERSION + (ok ? ' · 최신이에요' : ' · 확인할 수 없어요');
            setTimeout(function () {
              var e2 = document.getElementById('app-update');
              if (e2) e2.textContent = '버전 ' + APP_VERSION + ' · 업데이트 확인';
            }, 2500);
          }, 1200);
        });
      });
    }
    document.getElementById('open-medmgr').addEventListener('click', function () {
      mmFilter = 'all';
      mmName = null;
      renderMedManager();
    });
    document.getElementById('export-data').addEventListener('click', exportData);
    var impFile = document.getElementById('import-file');
    document.getElementById('import-data').addEventListener('click', function () { impFile.click(); });
    impFile.addEventListener('change', function () {
      var f = impFile.files && impFile.files[0];
      if (!f) return;
      if (!window.confirm('현재 기록을 이 파일 내용으로 덮어써요. 계속할까요?\n(먼저 내보내기로 백업해두면 안전해요)')) {
        impFile.value = '';
        return;
      }
      importData(f, function (ok, msg) {
        impFile.value = '';
        if (ok) { applyTheme(); window.alert('불러오기 완료!'); go('home'); }
        else { window.alert('불러오기 실패: ' + msg); }
      });
    });
    /* ===== 클라우드 백업 조작 ===== */
    var cStatus = document.getElementById('cloud-status');
    function say(msg, kind) {
      if (!cStatus) return;
      cStatus.textContent = msg || '';
      cStatus.className = 'settings-status' + (kind ? ' ' + kind : '');
    }
    var cToggle = document.getElementById('cloud-toggle');
    if (cToggle) cToggle.addEventListener('click', function () {
      if (cloudOn()) {
        storage.set(KEY.cloudOn, false);
        renderSettings();
        return;
      }
      // 켜기: 코드 만들고 즉시 한 번 올려서 실제로 되는지 확인
      var k = ensureCloudKey();
      say('백업하는 중…');
      cToggle.disabled = true;
      cloudPush(k, function (ok, res) {
        cToggle.disabled = false;
        if (!ok) { say('백업 실패: ' + res, 'err'); return; }
        storage.set(KEY.cloudOn, true);
        renderSettings();
        var el = document.getElementById('cloud-status');
        if (el) { el.textContent = '백업 완료! 복구 코드를 꼭 따로 적어두세요.'; el.className = 'settings-status ok'; }
      });
    });
    var cPush = document.getElementById('cloud-push');
    if (cPush) cPush.addEventListener('click', function () {
      var k = cloudKey(); if (!k) return;
      say('백업하는 중…'); cPush.disabled = true;
      cloudPush(k, function (ok, res) {
        cPush.disabled = false;
        if (ok) { say('백업 완료 · ' + fmtTimeKoMin(Date.now()), 'ok'); }
        else say('백업 실패: ' + res, 'err');
      });
    });
    var cCopy = document.getElementById('cloud-copy');
    if (cCopy) cCopy.addEventListener('click', function () {
      var code = cloudKey() || '';
      var okMsg = function () { say('복구 코드를 복사했어요. 안전한 곳에 붙여넣어 두세요.', 'ok'); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).then(okMsg, function () { window.prompt('복구 코드', code); });
      } else { window.prompt('복구 코드', code); }
    });
    var cRestore = document.getElementById('cloud-restore');
    if (cRestore) cRestore.addEventListener('click', function () {
      var input = window.prompt('복구 코드를 붙여넣어 주세요.\n(예전 폰의 설정 화면 또는 내보내기 파일에 있어요)', '');
      if (input === null) return;
      var k = String(input).trim();
      if (!CLOUD_RE.test(k)) { say('코드 형식이 올바르지 않아요.', 'err'); return; }
      say('불러오는 중…'); cRestore.disabled = true;
      cloudFetch(k, function (ok, res) {
        cRestore.disabled = false;
        if (!ok) { say('복원 실패: ' + res, 'err'); return; }
        var payload = res && res.data ? res.data : res;
        if (!payload || !Array.isArray(payload.meds)) { say('그 코드로 저장된 백업이 없어요.', 'err'); return; }
        var n = recordCount(payload);
        if (!window.confirm('클라우드 기록 ' + n + '건을 불러와 현재 기록을 덮어써요.\n계속할까요?')) { say(''); return; }
        try {
          applySnapshot(payload);
          storage.set(KEY.cloudKey, k);
          storage.set(KEY.cloudOn, true);
          storage.set(KEY.cloudAt, Date.now());
          applyTheme();
          window.alert('복원 완료! (' + n + '건)');
          go('home');
        } catch (e) { say('복원 실패: ' + (e.message || '알 수 없는 오류'), 'err'); }
      });
    });

  }

  /* ===== 약 추가/수정 폼 ===== */
  function renderMedForm() {
    app.className = 'no-nav';
    var editing = state.editMedId ? medById(state.editMedId) : null;
    var curType = editing ? (editing.type || 'interval') : 'interval';
    // 설정에서 여는 '자주 찾는 약 추가' 모드(mt.favorites에 저장, 홈엔 안 뜸)
    var favMode = !!state.favMode;
    // 수정·자주찾는약추가에선 기록 방식 토글 없이 '간격 유무'로 타입 자동 판단(간격 있으면 트래킹, 비우면 매일 체크)
    var inferMode = editing || favMode;
    var CATALOG = comboList(); // 자주 찾는 약(맨 위) + 기본 목록
    var favCount = getFavorites().length; // 앞쪽 favCount개가 '자주 찾는 약'

    // 약 이름: 직접 만든 콤보(검색 + 목록 선택). datalist가 iOS에서 안 뜨는 문제 대응
    var nameFieldHtml =
      '<div class="form-field">' +
        '<label for="f-name">약 이름</label>' +
        '<div class="combo" id="name-combo">' +
          '<input id="f-name" type="text" autocomplete="off" ' +
            'placeholder="약 이름 검색 또는 직접 입력" value="' + (editing ? esc(editing.name) : '') + '">' +
          '<button type="button" class="combo-caret" id="name-caret" aria-label="약 목록 열기">' + ICON.chevron + '</button>' +
          '<ul class="combo-list" id="name-list" hidden>' +
            CATALOG.map(function (c, i) {
              var isFav = i < favCount;
              return '<li data-cat="' + i + '"' + (isFav ? ' class="fav"' : '') + '>' +
                (isFav ? '<span class="fav-star">★</span>' : '') + esc(c.name) + '</li>';
            }).join('') +
          '</ul>' +
        '</div>' +
        (editing ? '' : '<p class="form-hint">목록에서 고르면 간격·최대치·단위가 자동 입력돼요. 없는 약은 그냥 이름을 입력하세요.</p>') +
      '</div>';

    // 단위: 직접 입력 대신 선택
    var UNITS = ['정', '캡슐', '포', '회'];
    var curUnit = editing ? editing.unit : '정';
    if (UNITS.indexOf(curUnit) < 0) UNITS.unshift(curUnit); // 기존 커스텀 단위 보존
    var unitOptions = UNITS.map(function (u) {
      return '<option value="' + esc(u) + '"' + (u === curUnit ? ' selected' : '') + '>' + esc(u) + '</option>';
    }).join('');

    app.innerHTML =
      '<div class="back-head">' +
        '<button id="back" aria-label="뒤로">←</button>' +
        '<h1>' + (editing ? '약 수정' : (favMode ? '자주 찾는 약 추가' : '약 추가')) + '</h1>' +
      '</div>' +
      '<div class="card">' +
        nameFieldHtml +
        // 기록 방식은 '홈 약 추가'에서만 선택. 수정·자주찾는약추가에선 감춤(간격 유무로 자동 판단)
        (editing || favMode ? '' :
          '<div class="form-field">' +
            '<label>기록 방식</label>' +
            '<div class="type-select">' +
              '<button type="button" data-type="interval" class="' + (curType === 'interval' ? 'active' : '') + '">' +
                '<b>간격 트래커</b><span>다음 복용 가능 시각 계산</span></button>' +
              '<button type="button" data-type="check" class="' + (curType === 'check' ? 'active' : '') + '">' +
                '<b>복용 체크</b><span>먹었는지만 기록</span></button>' +
            '</div>' +
          '</div>') +
        '<div class="form-row">' +
          '<div class="form-field" id="field-interval">' +
            '<label for="f-interval">최소 간격 (시간)</label>' +
            '<input id="f-interval" type="number" inputmode="decimal" min="0.5" step="0.5" placeholder="4" value="' + (editing && editing.intervalHours != null ? editing.intervalHours : '') + '">' +
          '</div>' +
          '<div class="form-field">' +
            '<label for="f-max" id="label-max">1일 최대 (개수)</label>' +
            '<input id="f-max" type="number" inputmode="numeric" min="1" step="1" placeholder="8" value="' + (editing && editing.maxPerDay != null ? editing.maxPerDay : '') + '">' +
          '</div>' +
          '<div class="form-field form-unit">' +
            '<label for="f-unit">단위</label>' +
            '<select id="f-unit">' + unitOptions + '</select>' +
          '</div>' +
        '</div>' +
        (inferMode ? '<p class="form-hint">최소 간격을 넣으면 \'간격 트래커\', 비우면 \'복용 체크\'(매일 먹었는지만 기록)가 돼요.</p>' : '') +
        '<p class="form-error" id="form-error"></p>' +
        '<div class="form-actions">' +
          '<button type="button" class="pill-btn secondary" id="cancel">취소</button>' +
          '<button type="button" class="pill-btn" id="save">저장</button>' +
        '</div>' +
      '</div>';

    var typeButtons = app.querySelectorAll('.type-select button');
    function setType(t) {
      curType = t;
      typeButtons.forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-type') === t); });
      applyTypeUI();
    }
    function applyTypeUI() {
      // 수정·간단추가에선 간격칸을 항상 보이게(비우면 매일 체크로 전환 가능)
      document.getElementById('field-interval').style.display = (inferMode || curType === 'interval') ? '' : 'none';
      document.getElementById('label-max').textContent = curType === 'interval' ? '1일 최대 (개수)' : '1일 최대 (선택)';
    }
    typeButtons.forEach(function (btn) {
      btn.addEventListener('click', function () { setType(btn.getAttribute('data-type')); });
    });
    applyTypeUI();

    // 약 이름 콤보: 목록 선택/검색 + 직접 입력
    var nameInput = document.getElementById('f-name');
    var nameList = document.getElementById('name-list');
    var nameCaret = document.getElementById('name-caret');
    function fillFromCatalog(c) {
      nameInput.value = c.name;
      document.getElementById('f-interval').value = c.intervalHours != null ? c.intervalHours : '';
      document.getElementById('f-max').value = c.maxPerDay != null ? c.maxPerDay : '';
      var unitSel = document.getElementById('f-unit');
      if (![].some.call(unitSel.options, function (o) { return o.value === c.unit; })) {
        unitSel.add(new Option(c.unit, c.unit));
      }
      unitSel.value = c.unit;
      setType(c.type || 'interval');
    }
    function renderNameList(filter) {
      var f = (filter || '').trim().toLowerCase();
      var any = false;
      [].forEach.call(nameList.children, function (li) {
        var nm = CATALOG[Number(li.getAttribute('data-cat'))].name.toLowerCase();
        var show = !f || nm.indexOf(f) >= 0;
        li.hidden = !show;
        if (show) any = true;
      });
      nameList.hidden = !any;
    }
    nameCaret.addEventListener('click', function (e) {
      e.preventDefault();
      if (nameList.hidden) { renderNameList(''); } else { nameList.hidden = true; }
    });
    nameInput.addEventListener('focus', function () { renderNameList(nameInput.value); });
    nameInput.addEventListener('input', function () {
      renderNameList(nameInput.value);
      var c = CATALOG.find(function (m) { return m.name === nameInput.value; });
      if (c) fillFromCatalog(c); // 이름이 정확히 일치하면 자동 입력
    });
    nameList.addEventListener('click', function (e) {
      var li = e.target.closest('[data-cat]');
      if (!li) return;
      fillFromCatalog(CATALOG[Number(li.getAttribute('data-cat'))]);
      nameList.hidden = true;
    });
    document.addEventListener('click', function (e) {
      var combo = document.getElementById('name-combo');
      if (combo && !e.target.closest('#name-combo')) nameList.hidden = true;
    });

    document.getElementById('back').addEventListener('click', backFromForm);
    document.getElementById('cancel').addEventListener('click', backFromForm);
    document.getElementById('save').addEventListener('click', function () {
      var name = document.getElementById('f-name').value.trim();
      var interval = parseFloat(document.getElementById('f-interval').value);
      var maxRaw = document.getElementById('f-max').value;
      var max = parseInt(maxRaw, 10);
      var unit = document.getElementById('f-unit').value.trim() || '정';

      // 인라인 오류 표시 (alert가 막히는 환경에서도 반응이 보이도록)
      var errEl = document.getElementById('form-error');
      function fail(msg, fieldId) {
        errEl.textContent = msg;
        errEl.style.display = 'block';
        var f = document.getElementById(fieldId);
        if (f) f.focus();
      }
      errEl.style.display = 'none';

      // 수정·간단추가에선 간격 유무로 방식 자동 판단(간격 있으면 트래킹, 비우면 매일 체크)
      var effType = inferMode ? (interval > 0 ? 'interval' : 'check') : curType;

      if (!name) { fail('약 이름을 검색하거나 직접 입력해 주세요.', 'f-name'); return; }
      if (effType === 'interval') {
        if (!(interval > 0)) { fail('최소 간격(시간)을 입력해 주세요.', 'f-interval'); return; }
        if (!(max > 0)) { fail('1일 최대 개수를 입력해 주세요.', 'f-max'); return; }
      } else {
        interval = null;
        max = maxRaw && max > 0 ? max : null;
      }

      var record = {
        id: editing ? editing.id : uid(),
        name: name, unit: unit, type: effType,
        intervalHours: interval, maxPerDay: max
      };
      // 폼에 없는 설정(알림 시각 등)은 수정해도 그대로 유지
      if (editing) {
        if (editing.alarmMode) record.alarmMode = editing.alarmMode;
        if (editing.alarmTime) record.alarmTime = editing.alarmTime;
      }
      if (favMode) {
        // '자주 찾는 약'은 mt.favorites에만 저장 — 홈(트래킹 약)엔 영향 없음
        var favs = getFavorites();
        favs.push(record);
        saveFavorites(favs);
      } else {
        var meds = getMeds();
        if (editing) meds = meds.map(function (mm) { return mm.id === editing.id ? record : mm; });
        else meds.push(record);
        saveMeds(meds);
      }
      backFromForm();
    });

    function backFromForm() {
      if (state.returnTo === 'medDetail' && state.detailMedId) go('medDetail', {});
      else if (state.returnTo === 'settings') go('settings');
      else go('home');
    }
  }

  /* ===== 하단 내비 ===== */
  // Lucide 아이콘 (viewBox 24, stroke 2, round)
  function lucide(inner, cls) {
    return '<svg class="lucide' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + inner + '</svg>';
  }
  var ICON = {
    // pill (lucide) — 아래쪽 절반만 아이콘 색의 저투명도로 채워 은은한 fill 느낌
    pillPlus: lucide('<path d="M15.5 15.5 10.5 20.5a4.95 4.95 0 0 1-7-7l5-5Z" fill="currentColor" fill-opacity="0.22" stroke="none"/><path d="m10.5 20.5 10-10a4.95 4.95 0 1 0-7-7l-10 10a4.95 4.95 0 1 0 7 7Z"/><path d="m8.5 8.5 7 7"/>', 'btn-ico'),
    // check (lucide)
    check: lucide('<path d="M20 6 9 17l-5-5"/>', 'btn-ico'),
    // pencil (lucide)
    edit: lucide('<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>'),
    // trash-2 (lucide)
    trash: lucide('<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>'),
    // house (lucide)
    home: lucide('<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
    // calendar-days (lucide)
    cal: lucide('<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/>'),
    // settings-2 / sliders (lucide)
    gear: lucide('<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>'),
    // chevron-down (lucide)
    chevron: lucide('<path d="m6 9 6 6 6-6"/>'),
    // chevron-left (lucide)
    chevronL: lucide('<path d="m15 18-6-6 6-6"/>'),
    // download (lucide) — 내보내기
    download: lucide('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>'),
    // upload (lucide) — 불러오기
    upload: lucide('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>'),
    // info (lucide) — 도움말 버튼. 좌우 대칭이라 물음표보다 단순하고 정중앙으로 보임
    help: lucide('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>'),
    // arrow-up-down (lucide) — 정렬 버튼
    sort: lucide('<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>', 'btn-ico'),
    // grip-vertical (lucide) — 드래그 핸들 느낌
    grip: lucide('<circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/>'),
    // chevron-up / down (lucide) — 순서 이동
    arrowUp: lucide('<path d="m18 15-6-6-6 6"/>'),
    arrowDown: lucide('<path d="m6 9 6 6 6-6"/>'),
    // 약 관리 라벨용 — 별은 채워서, 종은 선으로
    star: '<svg class="lucide" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">' +
      '<polygon points="12 2 15.1 8.6 22 9.3 17 14.1 18.2 21 12 17.8 5.8 21 7 14.1 2 9.3 8.9 8.6"/></svg>',
    bell: lucide('<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>'),
    chevronR: lucide('<path d="m9 18 6-6-6-6"/>'),
    close: lucide('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
    clock: lucide('<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>')
  };

  function bottomNavHtml(active) {
    function item(key, ico, label) {
      return '<button data-nav="' + key + '" class="' + (active === key ? 'active' : '') + '">' +
        ico + label + '</button>';
    }
    return '<nav class="bottom-nav">' +
      item('home', ICON.home, '홈') +
      item('calendar', ICON.cal, '달력') +
      item('settings', ICON.gear, '설정') +
      '</nav>';
  }
  function bindBottomNav() {
    app.querySelectorAll('[data-nav]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        go(btn.getAttribute('data-nav'));
      });
    });
  }

  /* ===== 시작 ===== */
  migrate();
  applyTheme();

  /* ===== 알림을 누르고 들어온 경우 그 약 화면으로 ===== */
  // 알림에서 열리면 주소에 ?med=<약 id>가 붙는다
  function openMedFromNotif(id) {
    if (!id || !medById(id)) return false;
    go('medDetail', { detailMedId: id, returnTo: 'home' });
    return true;
  }
  var notifMedId = null;
  try {
    notifMedId = new URLSearchParams(window.location.search).get('med');
    if (notifMedId) {
      // 주소는 바로 정리 — 다음에 열 때 또 그 화면으로 가지 않도록
      window.history.replaceState({}, '', window.location.pathname);
    }
  } catch (e) { notifMedId = null; }

  if (!(notifMedId && openMedFromNotif(notifMedId))) render();

  // 앱이 이미 떠 있는 상태에서 알림을 누른 경우 (서비스워커가 알려준다)
  if ('serviceWorker' in navigator && navigator.serviceWorker.addEventListener) {
    navigator.serviceWorker.addEventListener('message', function (ev) {
      var d = ev && ev.data;
      if (d && d.type === 'open-med') openMedFromNotif(d.med);
    });
  }

  // 시스템 테마 변경 추종 (테마가 '시스템'일 때만 상태바 색 갱신)
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () {
      if (getTheme() === 'system') applyTheme();
    });
  }

  // 탭 복귀 시 화면 갱신 (자정 넘김·백그라운드 경과 반영) + 밀린 백업 올리기
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) { render(); cloudCatchUp(); ensurePushRegistered(); if (notifOn()) syncAlarms(); }
  });
  // 인터넷이 돌아오면, 앱을 켤 때 못 올린 게 있으면 자동으로 다시 시도
  window.addEventListener('online', function () { cloudCatchUp(); ensurePushRegistered(); if (notifOn()) syncAlarms(); });
  setTimeout(function () { cloudCatchUp(); ensurePushRegistered(); if (notifOn()) syncAlarms(); }, 2000);

  // 서비스워커 등록 (미리보기 등 지원 안 되는 환경은 조용히 통과)
  if ('serviceWorker' in navigator) {
    // 새 버전이 제어를 넘겨받으면 한 번 자동 새로고침해 최신 화면 적용
    var hadController = !!navigator.serviceWorker.controller;
    var refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (refreshing || !hadController) return; // 첫 설치 시엔 새로고침 안 함
      refreshing = true;
      window.location.reload();
    });
    var swReg = null;
    function checkForUpdate() {
      if (swReg && swReg.update) { try { swReg.update(); } catch (e) { /* noop */ } }
    }
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('./sw.js').then(function (reg) {
        swReg = reg;
        checkForUpdate(); // 새 배포를 최대한 빨리 확인
      }).catch(function () { /* noop */ });
    });
    // 앱을 다시 열거나 포그라운드로 돌아올 때마다 업데이트 확인 (PWA에서 새 버전이 잘 잡히도록)
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') checkForUpdate();
    });
    window.addEventListener('focus', checkForUpdate);
  }
})();

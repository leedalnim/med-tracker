/* 복약 트래커 — Vanilla JS, localStorage 전용 */
(function () {
  'use strict';

  // 화면에 표시할 버전 — sw.js의 CACHE_NAME과 같이 올릴 것
  var APP_VERSION = 'v131';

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
    calY: now0.getFullYear(),
    calM: now0.getMonth(),        // 0-11
    selKey: todayKey(),
    sortMode: false,              // 홈 약 순서 변경 모드
    sortIds: null,                // 정렬 모드 임시 순서 (id 배열)
    periodFilter: 'all',          // 생리 기록 목록 필터: 'all'|'period'|'spotting'
    histMonth: 'all',             // 복용 내역에서 보고 있는 달 ('all' | 'YYYY-MM')
    histLimit: 0,                 // 복용 내역에 지금까지 펼친 건수 (0이면 기본값 사용)
    histOpen: false,              // 상세의 '전체 기록'을 펼쳤는지
    wkOff: 0,                     // 상세의 7일 차트를 몇 묶음 뒤로 넘겼는지 (0 = 최근 7일)
    daySel: null,                 // 상세에서 고른 날짜 (null이면 오늘)
    chipOpen: null,               // 달력에서 수정·삭제를 펼친 기록 id
    cycFocus: 'per'               // 생리 주기 링에서 보는 것: 'per'|'ovu'|'fer'
  };
  var app = document.getElementById('app');
  var tickTimer = null;

  /* ===== 모션 =====
     화면은 상태가 바뀔 때마다 통째로 다시 그린다. 그대로 두면 옛 모습이 툭 사라지고
     새 모습이 툭 나타나 딱딱하다. 그래서 다시 그리기 전후의 자리를 견주어
       - 그대로 있는 것은 옛 자리에서 새 자리로 미끄러지고
       - 새로 생긴 것은 스며들고, 없어진 것은 그 자리에서 흐려지게 한다.
     data-k 이름이 같으면 '같은 것'으로 본다. 그림만 다루고 기록에는 손대지 않는다. */
  // 스프링 곡선: 천천히 출발해 천천히 멈춘다 (z가 1에 가까울수록 튕김이 없다)
  function springEase(z, alt) {
    if (!(window.CSS && CSS.supports && CSS.supports('transition-timing-function', 'linear(0, 1)'))) return alt;
    var w = 6.9 / z, wd = w * Math.sqrt(1 - z * z), pts = [];
    for (var i = 0; i < 32; i++) {
      var t = i / 32;
      pts.push((1 - Math.exp(-z * w * t) * (Math.cos(wd * t) + z * w / wd * Math.sin(wd * t))).toFixed(4));
    }
    return 'linear(' + pts.join(', ') + ', 1)';
  }
  var SOFT = springEase(0.92, 'cubic-bezier(.32, .72, 0, 1)');
  var BOUNCE = springEase(0.74, 'cubic-bezier(.34, 1.25, .64, 1)');
  document.documentElement.style.setProperty('--soft', SOFT);

  var calmQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  function still() { return document.hidden || !app.animate || !!(calmQuery && calmQuery.matches); }

  var running = [];
  function run(el, frames, opt, done) {
    var o = { duration: 560, easing: SOFT, fill: 'both' };
    Object.keys(opt || {}).forEach(function (k) { o[k] = opt[k]; });
    var item = { a: el.animate(frames, o), done: done };
    running.push(item);
    item.a.onfinish = function () {
      var i = running.indexOf(item);
      if (i >= 0) running.splice(i, 1);
      if (done) done();
      item.a.cancel();
    };
  }
  function settle() { // 진행 중인 모션을 모두 끝낸다
    running.splice(0).forEach(function (it) {
      it.a.onfinish = null;
      it.a.cancel();
      if (it.done) it.done();
    });
  }
  // 숫자로 그리는 것(링)용. step이 false를 돌려주면 멈춘다
  function tween(ms, step) {
    if (still()) { step(1); return; }
    var t0 = null;
    step(0);
    requestAnimationFrame(function frame(t) {
      if (t0 === null) t0 = t;
      var k = Math.min(1, (t - t0) / ms), s = k * k * (3 - 2 * k);
      if (step(1 - Math.pow(1 - s, 1.7)) === false) return;
      if (k < 1) requestAnimationFrame(frame);
    });
  }

  function comeIn(el, i, o) {
    var kind = el.getAttribute('data-in') || 'rise', dir = o.dir || 0;
    if (kind === 'none') return;
    var from = { offset: 0, opacity: 0 }, opt = { duration: 520, delay: 110 + Math.min(i, 6) * 26 };
    if (kind === 'page' && dir) {
      from = { offset: 0, transform: 'translateX(calc(' + dir * 100 + '% + ' + dir * 40 + 'px))' };
      opt = { duration: 640 };
    } else if (kind === 'side' && dir) from.transform = 'translateX(' + dir * 22 + 'px)';
    else if (kind === 'drop') { from.transform = 'translateY(-40px)'; opt = { duration: 780, delay: 240, easing: BOUNCE }; }
    else if (kind === 'fill') { from = { offset: 0, transform: 'translateX(-101%)' }; opt = { duration: 680, delay: 160 }; }
    else if (kind === 'lift') { from = { offset: 0, transform: 'translateY(101%)' }; opt = { duration: 720, delay: 220 }; }
    else if (kind === 'pop') { from.transform = 'scale(.6)'; opt = { duration: 600, delay: 120, easing: BOUNCE }; }
    else if (kind === 'roll') { from.transform = 'translateY(12px)'; opt.delay = 100; }
    else if (kind === 'hero') { from.transform = 'scale(.95)'; opt.delay = o.logged ? 920 : 120; }
    else if (kind === 'rise') from.transform = 'translateY(8px)';
    run(el, [from], opt);
  }
  // 사라지는 것: 떼어 낸 옛 조각을 제자리에 잠깐 얹어 두고 흐린다
  function goOut(b, host, at, o) {
    var el = b.el, kind = el.getAttribute('data-out') || '', dir = o.dir || 0;
    if (kind === 'none') return;
    [el].concat([].slice.call(el.querySelectorAll('*'))).forEach(function (n) {
      ['id', 'data-k', 'data-ink', 'data-size'].forEach(function (a) { n.removeAttribute(a); });
    });
    if (window.getComputedStyle(host).position === 'static') host.style.position = 'relative';
    el.setAttribute('inert', '');
    el.setAttribute('aria-hidden', 'true');
    el.classList.add('ghost');
    el.style.left = (b.x - at.x - host.clientLeft) + 'px';
    el.style.top = (b.y - at.y - host.clientTop) + 'px';
    el.style.width = (b.w + 0.5) + 'px'; // 반올림 때문에 글자가 줄바꿈되지 않게 반 픽셀 여유
    el.style.height = b.h + 'px';
    TEXT_LOOK.forEach(function (p) { el.style[p] = b.look[p]; });
    host.appendChild(el);
    var to = { opacity: 0 }, opt = { duration: 170, easing: 'ease-out' };
    if (kind === 'page' && dir) {
      to = { transform: 'translateX(calc(' + dir * -100 + '% - ' + dir * 40 + 'px))' };
      opt = { duration: 640 };
    } else if (kind === 'side') to.transform = 'translateX(' + dir * -14 + 'px)';
    else if (kind === 'roll') to.transform = 'translateY(-12px)';
    else if (kind === 'pop') to.transform = 'scale(.7)';
    run(el, [{ opacity: b.op, transform: 'none' }, to], opt, function () { el.remove(); });
  }

  // 떼어 내면 부모에게서 물려받던 글자 모양을 잃는다. 미리 적어 두었다가 그대로 입힌다
  var TEXT_LOOK = ['fontSize', 'fontWeight', 'letterSpacing', 'lineHeight', 'color', 'textAlign', 'whiteSpace', 'fontVariantNumeric'];
  function upKey(el) {
    var up = el.parentElement && el.parentElement.closest('[data-k]');
    return up ? up.getAttribute('data-k') : '';
  }
  function inkOf(el) {
    var cs = window.getComputedStyle(el);
    var ink = { color: cs.color, backgroundColor: cs.backgroundColor, borderColor: cs.borderTopColor };
    if (el.hasAttribute('data-ink-w')) ink.width = cs.width;
    return ink;
  }
  function glide(redraw, o) {
    o = o || {};
    if (still()) { redraw(); return; }
    var busy = running.length > 0, y0 = window.scrollY, was = {}, inks = {};
    app.querySelectorAll('[data-k]').forEach(function (el) {
      var r = el.getBoundingClientRect(), cs = window.getComputedStyle(el), look = {};
      TEXT_LOOK.forEach(function (p) { look[p] = cs[p]; });
      look.lineHeight = parseFloat(cs.lineHeight) / parseFloat(cs.fontSize) || cs.lineHeight; // 배수로 두어야 안쪽 글자에도 맞는다
      was[el.getAttribute('data-k')] = {
        el: el, up: upKey(el), x: r.left, y: r.top + y0, w: r.width, h: r.height, sx: el.scrollLeft,
        op: busy ? Number(cs.opacity) : 1, look: look
      };
    });
    app.querySelectorAll('[data-ink]').forEach(function (el) { inks[el.getAttribute('data-ink')] = inkOf(el); });

    redraw();
    settle();

    var live = [], now = {}, kept = {};
    app.querySelectorAll('[data-k]').forEach(function (el) {
      var k = el.getAttribute('data-k'), b = was[k], size = el.getAttribute('data-size');
      var n = { el: el, k: k, up: upKey(el), b: b, size: size };
      if (b && b.up === n.up) {
        kept[k] = true;
        if (b.sx) el.scrollLeft = b.sx;
        if (size) n.to = size === 'w' ? el.offsetWidth : el.offsetHeight;
      }
      live.push(n);
    });
    // 1) 크기부터 옛 크기로 돌려놓고 새 크기로 흐르게 한다.
    //    높이는 아래 내용을 함께 밀고, 폭은 바깥 여백으로 상쇄해 줄바꿈이 튀지 않게 한다
    live.forEach(function (n) {
      if (n.to == null) return;
      if (n.size === 'w' && Math.abs(n.b.w - n.to) > 0.5) {
        run(n.el, [{ width: n.b.w + 'px', marginRight: (n.to - n.b.w) + 'px' }, { width: n.to + 'px', marginRight: '0px' }]);
      } else if (n.size === 'h' && Math.abs(n.b.h - n.to) > 0.5) {
        n.el.style.clipPath = 'inset(-9px -20px 0 -20px)';
        run(n.el, [{ height: n.b.h + 'px' }, { height: n.to + 'px' }], null, function () { n.el.style.clipPath = ''; });
      }
    });
    // 2) 그 상태에서의 자리를 잰다
    var sy = window.scrollY;
    live.forEach(function (n) {
      var r = n.el.getBoundingClientRect();
      now[n.k] = { el: n.el, x: r.left, y: r.top + sy };
    });
    // 3) 자리 이동 · 등장
    var fresh = 0;
    live.forEach(function (n) {
      if (kept[n.k]) {
        var a = now[n.k], pb = was[n.up], pa = now[n.up], b = n.b;
        var dx = b.x - a.x - (n.up ? pb.x - pa.x : 0), dy = b.y - a.y - (n.up ? pb.y - pa.y : 0);
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) run(n.el, [{ offset: 0, transform: 'translate(' + dx + 'px, ' + dy + 'px)' }]);
        if (b.op < 0.98) run(n.el, [{ offset: 0, opacity: b.op }], { duration: 300 });
      } else if (!n.up || kept[n.up]) comeIn(n.el, fresh++, o);
    });
    app.querySelectorAll('[data-ink]').forEach(function (el) {
      var b = inks[el.getAttribute('data-ink')], a = b && inkOf(el);
      if (!b || Object.keys(b).every(function (p) { return a[p] === b[p]; })) return;
      b.offset = 0;
      run(el, [b], b.width ? null : { duration: 320, easing: 'ease' });
    });
    // 4) 퇴장
    Object.keys(was).forEach(function (k) {
      var b = was[k];
      if (kept[k] || b.el.isConnected || (b.up && !kept[b.up])) return;
      // 얹을 자리는 '옛 부모' 기준 — 부모가 미끄러지면 함께 미끄러진다
      var host = b.up ? now[b.up].el : app, r = app.getBoundingClientRect();
      goOut(b, host, b.up ? was[b.up] : { x: r.left, y: r.top + sy }, o);
    });
    if (window.scrollY !== y0) window.scrollTo(0, y0); // 재는 사이 문서가 짧아져 밀렸으면 되돌린다
  }

  // 화면에 들어올 때 한 번만 도는 모션 (다시 그릴 때는 돌지 않는다)
  function enterScreen() {
    settle();
    if (still()) return;
    var deep = state.screen === 'medDetail' || state.screen === 'period' || state.screen === 'calendar';
    var i = 0;
    [].forEach.call(app.children, function (el) {
      if (el.classList.contains('bottom-nav')) return;
      var from = { offset: 0, opacity: 0 };
      if (deep) from.transform = 'translateY(14px)';
      run(el, [from], { duration: deep ? 680 : 320, delay: deep ? Math.min(i++, 7) * 48 : 0, easing: deep ? SOFT : 'ease-out' });
    });
    if (state.screen === 'medDetail') detailIn();
    else if (state.screen === 'calendar') calendarIn();
    else if (state.screen === 'period') periodIn();
  }

  // 들어간 화면은 맨 위에서 시작하고, 돌아오면 보던 자리로 되돌린다
  var DEPTH = { medDetail: 1, period: 1, medForm: 2 }, scrollMem = {};

  function go(screen, opts) {
    opts = opts || {};
    closeInput(true);
    var back = (DEPTH[screen] || 0) < (DEPTH[state.screen] || 0);
    scrollMem[state.screen] = window.scrollY;
    state.screen = screen;
    if ('editMedId' in opts) state.editMedId = opts.editMedId;
    else if (screen !== 'medForm') state.editMedId = null;
    if ('detailMedId' in opts) state.detailMedId = opts.detailMedId;
    if ('returnTo' in opts) state.returnTo = opts.returnTo;
    state.favMode = !!opts.favMode; // '자주 찾는 약' 추가 모드 (mt.favorites 저장, 홈엔 안 뜸)
    state.sortMode = false; // 다른 화면으로 이동하면 정렬 모드 해제
    state.sortIds = null;
    state.histMonth = 'all'; // 복용 내역 보기 상태도 초기화
    state.histLimit = 0;
    state.histOpen = false;
    state.wkOff = 0;
    state.daySel = null;
    state.chipOpen = null;
    state.cycFocus = 'per';
    render();
    window.scrollTo(0, back ? scrollMem[screen] || 0 : 0);
    enterScreen();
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
  function pieShapes(frac) {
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
      fill = '<path class="pring-fill" d="M60 60 L' + x0.toFixed(2) + ' ' + y0.toFixed(2) +
        ' A' + RR + ' ' + RR + ' 0 ' + large + ' 1 ' + x1.toFixed(2) + ' ' + y1.toFixed(2) + ' Z"></path>';
      arc = '<path class="pring-arc" fill="none" d="M' + x0.toFixed(2) + ' ' + y0.toFixed(2) +
        ' A' + RR + ' ' + RR + ' 0 ' + large + ' 1 ' + x1.toFixed(2) + ' ' + y1.toFixed(2) + '"></path>';
    }
    return '<circle class="pring-track" cx="60" cy="60" r="' + RR + '"></circle>' + fill + arc;
  }
  function pieRingSvg(frac, centerHtml) {
    return '<svg viewBox="0 0 120 120" aria-hidden="true">' + pieShapes(frac) + '</svg>' + (centerHtml || '');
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
        // 큰 숫자가 없는 상태('지금 복용 가능' 등)에선 이 문구가 주인공이라 크게
        '<div class="hero-label' + cls + (bigVal ? '' : ' solo') + '">' + topLabel + '</div>' +
        (bigVal ? '<div class="hero-big"' + (bigId || '') + '>' + esc(bigVal) + '</div>' : '') +
        (subLabel ? '<div class="hero-sub">' + esc(subLabel) + '</div>' : '') +
        heroBtn;
    var sig = (s.reached ? 'max' : s.ready ? 'ready' : waiting ? 'wait' : 'near') + ':' + (s.last ? s.last.id : '');
    return heroRingHtml(frac, sig, heroCenter);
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
    var grip = moveActions ? wrap : content; // 줄은 드러난 버튼 위를 잡고 되밀어도 닫힌다
    var closedX = moveActions ? openPx : 0;
    var openX = moveActions ? 0 : -openPx;
    var lo = Math.min(openX, closedX), hi = Math.max(openX, closedX);
    var startX = 0, startY = 0, lastDx = 0, lastT = 0, speed = 0, dragging = false, moved = false, horiz = false, baseOpen = false;
    grip.addEventListener('pointerdown', function (e) {
      startX = e.clientX; startY = e.clientY; lastDx = 0; lastT = e.timeStamp; speed = 0;
      dragging = true; moved = false; horiz = false;
      baseOpen = wrap.classList.contains('open');
      mover.style.transition = 'none';
    });
    grip.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var dx = e.clientX - startX, dy = e.clientY - startY;
      if (e.timeStamp > lastT) speed = (dx - lastDx) / (e.timeStamp - lastT); // px/ms
      lastDx = dx; lastT = e.timeStamp;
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
        if (Math.abs(speed) > 0.35) opened = speed < 0; // 짧게 튕긴 손짓은 방향을 따른다
        if (opened) { closeAllSwipe(wrap); wrap.classList.add('open'); }
        else wrap.classList.remove('open');
      }
    }
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
    if (moveActions) mover.addEventListener('click', function (e) { // 밀다 놓은 손은 누른 것이 아니다
      if (moved) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    content.addEventListener('click', function (e) {
      if (e.target.closest('button') || e.target.closest('input')) return;
      if (moved) { e.preventDefault(); return; }
      if (wrap.classList.contains('open')) { wrap.classList.remove('open'); return; }
      if (onTap) onTap();
    });
  }

  function bindRowSwipe(root) { // 기록 한 줄: 밀거나 눌러서 수정·삭제를 연다
    root.querySelectorAll('.row-swipe').forEach(function (wrap) {
      attachSwipe(wrap, 140, function () { closeAllSwipe(wrap); wrap.classList.add('open'); }, true);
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

  /* ===== 기록 입력 창 =====
     달력·약 상세·생리 주기에서 기록을 넣거나 고칠 때 모두 이 창 하나를 쓴다.
     iOS 기본 피커는 앱과 따로 놀고 고르는 도중에 닫히기도 해서 휠과 달력을 직접 그린다.
     여기서는 값을 고르기만 하고, 저장은 창을 연 화면이 맡는다(onSave). */
  var inputEl = null;
  var WHEEL_H = 44; // 휠 한 칸 높이 — style.css의 .wh-col button과 같아야 한다

  function closeInput(now) {
    var el = inputEl;
    if (!el) return;
    inputEl = null;
    app.inert = false;
    el.style.pointerEvents = 'none';
    var sheet = el.querySelector('.sheet'), dim = el.querySelector('.rec-dim');
    if (now || still()) { el.remove(); return; }
    var at = sheet.style.transform || 'none';
    dim.style.opacity = 0;
    sheet.style.transform = 'translateY(105%)';
    run(dim, [{ offset: 0, opacity: 1 }], { duration: 440, easing: 'ease' });
    run(sheet, [{ offset: 0, transform: at }], { duration: 440 }, function () { el.remove(); });
  }

  // 창의 뼈대: 배경 · 머리 · 여닫는 모션 · 닫는 방법들. 내용은 부르는 쪽이 채운다
  function openShell(title, body, foot, cls) {
    closeInput(true);
    var el = inputEl = document.createElement('div'), fresh = true;
    el.className = 'rec-overlay';
    el.innerHTML = '<div class="rec-dim"></div>' +
      '<div class="sheet rec-sheet' + (cls ? ' ' + cls : '') + '" role="dialog" aria-modal="true" aria-label="' + esc(title) + '" tabindex="-1">' +
        '<div class="rec-top"><div class="sheet-grab"></div>' +
          '<div class="sheet-head"><div><h3>' + esc(title) + '</h3><div class="rec-sub"></div></div>' +
            '<button class="sheet-btn" data-close aria-label="닫기">' + ICON.close + '</button></div></div>' +
        '<div class="sheet-body">' + body + '</div>' + (foot ? '<div class="rec-foot">' + foot + '</div>' : '') +
      '</div>';
    document.body.appendChild(el);
    app.inert = true;
    setTimeout(function () { fresh = false; }, 350); // 두 번 누른 탭이 막 열린 창을 닫지 않게
    var sheet = el.querySelector('.sheet');
    el.addEventListener('click', function (e) {
      if (inputEl !== el) return;
      if (e.target.closest('[data-close]') || (e.target.classList.contains('rec-dim') && !fresh)) closeInput();
    });
    el.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeInput(); });
    // 창 뒤의 화면이 따라 움직이지 않게 — 안에서 스크롤되는 곳만 빼고 막는다
    el.addEventListener('touchmove', function (e) {
      var body = e.target.closest('.sheet-body');
      if (e.target.closest('.wh-col') || (body && body.scrollHeight > body.clientHeight + 1)) return;
      if (e.cancelable) e.preventDefault();
    }, { passive: false });

    // 머리 부분을 잡아 내리면 닫힌다
    var top = el.querySelector('.rec-top'), y0 = 0, dy = 0, lastY = 0, lastT = 0, fast = 0, drag = false;
    top.addEventListener('pointerdown', function (e) {
      if (e.target.closest('button')) return;
      drag = true; y0 = lastY = e.clientY; lastT = e.timeStamp; dy = fast = 0;
      top.setPointerCapture(e.pointerId);
    });
    top.addEventListener('pointermove', function (e) {
      if (!drag) return;
      if (e.timeStamp > lastT) fast = (e.clientY - lastY) / (e.timeStamp - lastT);
      lastY = e.clientY; lastT = e.timeStamp;
      dy = Math.max(0, e.clientY - y0);
      sheet.style.transform = dy ? 'translateY(' + dy + 'px)' : '';
    });
    ['pointerup', 'pointercancel'].forEach(function (ev) {
      top.addEventListener(ev, function () {
        if (!drag || inputEl !== el) return;
        drag = false;
        if (dy > 110 || (dy > 12 && fast > 0.5)) { closeInput(); return; }
        sheet.style.transform = '';
        if (dy && !still()) run(sheet, [{ offset: 0, transform: 'translateY(' + dy + 'px)' }], { duration: 420 });
      });
    });

    sheet.focus({ preventScroll: true });
    if (!still()) {
      run(el.querySelector('.rec-dim'), [{ offset: 0, opacity: 0 }], { duration: 360, easing: 'ease' });
      run(sheet, [{ offset: 0, transform: 'translateY(100%)' }], { duration: 580 });
    }
    return el;
  }

  /* o: { title, sub(v), v, chips:[{id,name}], pick(v, 바뀐 값 이름), time, days, dateLabel, marks,
          label(v), stop(v), onSave(v), onDelete }
     v: { chip, key, h, m, days } — 쓰는 것만 넣으면 그 칸만 나온다. days는 고를 수 있는 가장 긴 기간 */
  function openInput(o) {
    var v = o.v, today = todayKey(), touched = false, calOpen = false, calMonth = null;
    var row = function (kind, label, prev, next, prevName, nextName) {
      return '<div class="rec-row" data-row="' + kind + '">' +
        '<button data-step="-1" aria-label="' + prevName + '">' + prev + '</button>' +
        (kind === 'key' ? '<button class="rec-val" aria-expanded="false">' : '<div class="rec-val">') +
          (label ? '<small>' + label + '</small>' : '') + '<b></b>' +
        (kind === 'key' ? '</button>' : '</div>') +
        '<button data-step="1" aria-label="' + nextName + '">' + next + '</button></div>';
    };
    var el = openShell(o.title,
          (o.chips ? '<div class="rec-chips">' + o.chips.map(function (c) {
            return '<button data-pick="' + esc(c.id) + '">' + esc(c.name) + '</button>';
          }).join('') + '</div>' : '') +
          (v.key && !o.fixedDate ? row('key', o.dateLabel, ICON.chevronL, ICON.chevronR, '하루 전', '하루 뒤') : '') +
          '<div class="rec-swap"><div class="rec-cal" hidden></div>' +
            (o.time ? '<div class="wheel"><div class="wh-band"></div>' +
              '<div class="wh-half"><div class="wh-col" data-wh="h" role="spinbutton" tabindex="0" aria-label="시" aria-valuemin="0" aria-valuemax="23"></div><span>시</span></div>' +
              '<div class="wh-half"><div class="wh-col" data-wh="m" role="spinbutton" tabindex="0" aria-label="분" aria-valuemin="0" aria-valuemax="59"></div><span>분</span></div>' +
            '</div>' : '') + '</div>' +
          (o.days ? row('days', '기간', '−', '+', '하루 줄이기', '하루 늘리기') : ''),
          (o.onDelete ? '<button class="rec-del">삭제</button>' : '') +
          '<button class="pill-btn rec-save"></button>');
    var $ = function (s) { return el.querySelector(s); };
    var swap = $('.rec-swap'), cal = $('.rec-cal'), wheel = $('.wheel'), save = $('.rec-save');

    function paint() { // 고른 값에 맞춰 글자와 버튼만 고친다
      $('.rec-sub').textContent = o.sub(v);
      el.querySelectorAll('[data-pick]').forEach(function (b) {
        var on = b.getAttribute('data-pick') === v.chip;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on);
      });
      var kr = $('[data-row="key"]'), dr = $('[data-row="days"]');
      if (kr) {
        kr.querySelector('b').textContent = (v.key.slice(0, 4) === today.slice(0, 4) ? '' : v.key.slice(0, 4) + '년 ') + fmtKeyShort(v.key);
        kr.querySelector('[data-step="1"]').disabled = v.key >= today;
        kr.querySelector('.rec-val').setAttribute('aria-expanded', calOpen);
      }
      if (dr) {
        dr.querySelector('b').textContent = v.days + '일간';
        dr.querySelector('[data-step="-1"]').disabled = v.days <= 1;
        dr.querySelector('[data-step="1"]').disabled = v.days >= o.days;
      }
      var why = o.stop ? o.stop(v) : ''; // 저장할 수 없으면 버튼이 그 이유를 말한다
      save.textContent = why || o.label(v);
      save.disabled = !!why;
    }

    /* 휠 — 스크롤은 브라우저에 맡겨 손맛을 살리고, 같은 숫자 묶음을 여러 번 이어 붙여 끝없이 돌게 한다 */
    var wheels = {};
    function makeWheel(name, n) {
      var col = $('[data-wh="' + name + '"]'), sets = n > 30 ? 7 : 13, mid = Math.floor(sets / 2) * n;
      var on = null, timer = null, held = false, goal = null, html = '';
      for (var i = 0; i < sets * n; i++) html += '<button tabindex="-1" aria-hidden="true">' + (name === 'm' ? pad2(i % n) : i % n) + '</button>';
      col.innerHTML = html;
      var items = col.children;
      function index() { return Math.max(0, Math.min(items.length - 1, Math.round(col.scrollTop / WHEEL_H))); }
      function mark() {
        if (calOpen) return; // 달력에 가려진 동안엔 스크롤 위치가 0으로 읽힌다
        var i = index();
        if (items[i] === on) return;
        if (on) on.classList.remove('on');
        on = items[i];
        on.classList.add('on');
        if (goal === null && v[name] !== i % n) { v[name] = i % n; paint(); }
        col.setAttribute('aria-valuenow', i % n);
        col.setAttribute('aria-valuetext', i % n + (name === 'h' ? '시' : '분'));
      }
      function rest() { // 멈추면 가운데 묶음의 같은 숫자로 옮겨 둔다 (끝에 닿지 않게, 눈에는 안 보인다)
        if (held || calOpen) return;
        var i = index(), want = mid + i % n;
        goal = null;
        if (v[name] !== i % n) { v[name] = i % n; paint(); }
        if (i === want) return;
        col.classList.add('jump');
        col.scrollTop = want * WHEEL_H;
        mark();
        requestAnimationFrame(function () { col.classList.remove('jump'); });
      }
      function to(i, smooth) { col.scrollTo({ top: i * WHEEL_H, behavior: smooth && !still() ? 'smooth' : 'auto' }); }
      function roll(i) { // 굴러가는 도중에 저장해도 지나가던 값이 아니라 도착할 값이 들어가게
        goal = v[name] = i % n;
        paint();
        to(i, true);
        clearTimeout(timer);
        timer = setTimeout(rest, 700);
      }
      col.addEventListener('scroll', function () {
        mark();
        clearTimeout(timer);
        timer = setTimeout(rest, 180);
      }, { passive: true });
      col.addEventListener('touchstart', function () { held = true; touched = true; goal = null; }, { passive: true });
      ['touchend', 'touchcancel'].forEach(function (ev) {
        col.addEventListener(ev, function () { held = false; clearTimeout(timer); timer = setTimeout(rest, 260); }, { passive: true });
      });
      col.addEventListener('wheel', function () { touched = true; goal = null; }, { passive: true });
      col.addEventListener('click', function (e) {
        var i = [].indexOf.call(items, e.target);
        if (i >= 0) { touched = true; roll(i); }
      });
      col.addEventListener('keydown', function (e) {
        var d = e.key === 'ArrowDown' ? 1 : (e.key === 'ArrowUp' ? -1 : 0);
        if (d) { e.preventDefault(); touched = true; goal = null; to(index() + d, false); }
      });
      wheels[name] = {
        put: function () { goal = null; to(mid + v[name], false); mark(); },
        roll: function (val) { // 가까운 쪽으로 굴러간다
          var i = index(), d = ((val - i) % n + n) % n;
          roll(i + (d > n / 2 ? d - n : d));
        }
      };
      wheels[name].put();
    }
    function setTime(hhmm) { // 아직 손대지 않은 휠만 그 약의 평소 시각으로 굴린다
      if (touched || !o.time || !hhmm) return;
      var p = hhmm.split(':');
      if (calOpen) { v.h = Number(p[0]); v.m = Number(p[1]); return; }
      wheels.h.roll(Number(p[0]));
      wheels.m.roll(Number(p[1]));
    }

    /* 날짜 달력 — 날짜를 누르면 휠 자리에 열린다 */
    function drawCal(dir) {
      var y = Number(calMonth.slice(0, 4)), m = Number(calMonth.slice(5)), last = new Date(y, m, 0).getDate();
      var html = '<div class="rc-head"><button data-mon="-1" aria-label="이전 달">' + ICON.chevronL + '</button><b>' + y + '년 ' + m + '월</b>' +
        '<button data-mon="1" aria-label="다음 달"' + (calMonth >= today.slice(0, 7) ? ' disabled' : '') + '>' + ICON.chevronR + '</button></div><div class="rc-grid">' +
        ['일', '월', '화', '수', '목', '금', '토'].map(function (w) { return '<span>' + w + '</span>'; }).join('');
      for (var b = new Date(y, m - 1, 1).getDay(); b > 0; b--) html += '<i></i>';
      for (var d = 1; d <= last; d++) {
        var k = calMonth + '-' + pad2(d);
        html += '<button data-date="' + k + '"' + (k > today ? ' disabled' : '') + ' class="' + (o.marks && o.marks[k] ? o.marks[k] : '') +
          (k === v.key ? ' on' : '') + '">' + d + '</button>';
      }
      cal.innerHTML = html + '</div>';
      if (dir && !still()) run(cal.querySelector('.rc-grid'), [{ offset: 0, opacity: 0, transform: 'translateX(' + dir * 24 + 'px)' }], { duration: 420 });
    }
    function flow(change) { // 높이가 바뀌는 만큼 창이 부드럽게 늘고 준다
      var h0 = swap.offsetHeight;
      change();
      var h1 = swap.offsetHeight;
      if (still() || Math.abs(h1 - h0) < 1) return;
      swap.style.clipPath = 'inset(-9px -20px 0 -20px)';
      run(swap, [{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: 460 }, function () { swap.style.clipPath = ''; });
    }
    function toggleCal(open) {
      if (calOpen === open) return;
      flow(function () {
        calOpen = open;
        if (open) { calMonth = v.key.slice(0, 7); drawCal(); }
        cal.hidden = !open;
        if (wheel) wheel.hidden = open;
        if (wheel && !open) { wheels.h.put(); wheels.m.put(); }
      });
      var show = open ? cal : wheel;
      if (show && !still()) run(show, [{ offset: 0, opacity: 0 }], { duration: 320, delay: 60, easing: 'ease' });
      paint();
    }
    function setKey(k) {
      v.key = k;
      if (o.usual) setTime(o.usual(v));
      if (calOpen) { calMonth = k.slice(0, 7); drawCal(); }
      paint();
    }

    el.addEventListener('click', function (e) {
      if (inputEl !== el) return;
      var t = e.target.closest('button') || e.target;
      if (t.hasAttribute('data-pick')) {
        v.chip = t.getAttribute('data-pick');
        if (o.usual) setTime(o.usual(v));
        paint();
      } else if (t.hasAttribute('data-step')) {
        var step = Number(t.getAttribute('data-step'));
        if (t.parentNode.getAttribute('data-row') === 'days') { v.days += step; paint(); }
        else setKey(addDays(v.key, step));
      } else if (t.hasAttribute('data-mon')) {
        var by = Number(t.getAttribute('data-mon'));
        flow(function () { calMonth = dateKey(new Date(Number(calMonth.slice(0, 4)), Number(calMonth.slice(5)) - 1 + by, 1).getTime()).slice(0, 7); drawCal(by); });
      } else if (t.hasAttribute('data-date')) { setKey(t.getAttribute('data-date')); toggleCal(false); }
      else if (t.classList.contains('rec-val') && t.tagName === 'BUTTON') toggleCal(!calOpen);
      else if (t.classList.contains('rec-del')) {
        // 저장 버튼 옆이라 잘못 누를 수 있어 한 번 더 묻는다
        if (!t.classList.contains('sure')) { t.classList.add('sure'); t.textContent = '삭제할까요?'; return; }
        o.onDelete();
        closeInput();
      } else if (t === save && !save.disabled) {
        if (o.onSave(v) !== false) closeInput();
        else paint();
      }
    });
    if (o.time) { makeWheel('h', 24); makeWheel('m', 60); }
    paint();
  }

  function hmText(v) { return v.h + '시 ' + v.m + '분'; }
  function hmOf(hhmm) { var p = hhmm.split(':'); return { h: Number(p[0]), m: Number(p[1]) }; }
  function pickedTs(v) { return combineDateTime(v.key, pad2(v.h) + ':' + pad2(v.m)); }
  function notYet(v) { return pickedTs(v) > Date.now() ? '아직 오지 않은 시각이에요' : ''; }

  // 먹은 기록의 시각 고치기 — 달력과 약 상세가 함께 쓴다
  function openDoseEdit(id, redraw) {
    var d = getDoses().find(function (x) { return x.id === id; });
    if (!d) return;
    var med = medById(d.medId), key = dateKey(d.ts), t = new Date(d.ts);
    openInput({
      title: '시각 수정', fixedDate: true, time: true,
      v: { key: key, h: t.getHours(), m: t.getMinutes() },
      sub: function () { return (med ? med.name : '삭제된 약') + ' · ' + fmtKeyShort(key); },
      label: function (v) { return hmText(v) + '으로 저장'; },
      stop: notYet,
      onSave: function (v) {
        if (v.h === t.getHours() && v.m === t.getMinutes()) return; // 그대로면 기록도 그대로
        if (!setDoseTime(id, pad2(v.h) + ':' + pad2(v.m))) return false;
        redraw();
      },
      onDelete: function () { removeDose(id); redraw(); }
    });
  }

  /* ===== 약 상세 ===== */
  function redrawDetail(o) { glide(renderMedDetail, o); }

  function mdLabel(key) { var d = keyToDate(key); return (d.getMonth() + 1) + '월 ' + d.getDate() + '일'; }
  function dayLabel(key) { return fmtKeyShort(key).replace(' · 오늘', ''); }

  // 상단 링. sig가 바뀔 때만(상태·마지막 복용이 달라질 때만) 새것으로 갈아 끼운다
  function heroRingHtml(frac, sig, center) {
    return '<div class="hero-ring pie" data-k="hero" data-frac="' + frac + '">' +
        pieRingSvg(frac, '').replace('<svg', '<svg data-k="ring:' + esc(sig) + '" data-in="none"') +
        '<div class="hero-center" data-k="hc:' + esc(sig) + '" data-in="hero">' + center + '</div>' +
      '</div>';
  }

  // 오늘 먹은 양을 알약 칸으로. 하루 한 번 먹는 약은 버튼이 이미 말해 주므로 두지 않는다
  function gaugeHtml(med, n) {
    var isCheck = med.type === 'check', max = med.maxPerDay || 0, slots = '';
    if (isCheck && max <= 1) return '';
    if (max && Math.max(max, n) <= 12) {
      for (var i = 0; i < Math.max(max, n); i++) {
        slots += '<span class="slot" data-k="gs:' + i + '">' + (i < n ? '<i class="cap" data-k="g:' + i + '" data-in="fill"></i>' : '') + '</span>';
      }
    } else if (max) {
      slots = '<span class="slot"><i class="cap" style="width:' + Math.min(100, n / max * 100) + '%"></i></span>';
    }
    return '<div class="gauge" data-k="gauge">' +
        '<div class="gauge-head"><span class="g-l">오늘' +
          '<b class="g-n' + (max && n > max ? ' over' : '') + '" data-k="gn:' + n + '" data-in="roll" data-out="roll">' + n + '</b>' +
          (max ? '/ ' + max + esc(med.unit || '회') : '번') + '</span>' +
          (isCheck ? '' : '<span class="g-r">최소 간격 ' + med.intervalHours + '시간</span>') +
        '</div>' +
        (slots ? '<div class="slots">' + slots + '</div>' : '') +
      '</div>';
  }

  function detailWeek() { // 보고 있는 7일 (오늘로 끝나는 묶음을 7일씩 뒤로)
    var t = todayKey(), a = [];
    for (var i = 6; i >= 0; i--) a.push(addDays(t, -(state.wkOff * 7 + i)));
    return a;
  }

  // 복용 기록 한 줄 — 밀거나 누르면 수정·삭제가 드러난다
  function detailRowHtml(d, where, gaps) {
    var circle = '';
    if (where === 'all') { // 왼쪽 원에 연·월/일 → 날짜 제목 줄이 필요 없음
      var dt = new Date(d.ts);
      circle = '<div class="dcirc' + (dateKey(d.ts) === todayKey() ? ' today' : '') + '">' +
          '<span class="ym">' + String(dt.getFullYear()).slice(2) + '.' + (dt.getMonth() + 1) + '</span>' +
          '<span class="dd">' + dt.getDate() + '</span>' +
        '</div>';
    }
    return '<div class="swipe-wrap row-swipe time-lead" data-k="' + where + ':' + esc(d.id) + '">' +
        '<div class="swipe-actions">' +
          '<button class="sw-act edit" data-md-edit="' + esc(d.id) + '">수정</button>' +
          '<button class="sw-act del" data-md-del="' + esc(d.id) + '">삭제</button>' +
        '</div>' +
        '<div class="dose-row swipe-content">' + circle +
          '<span class="d-time">' + esc(fmtTimeKoMin(d.ts)) + '</span>' +
          (gaps[d.id] ? '<span class="gap-t">' + gaps[d.id] + '</span>' : '') +
          '<span class="d-swipe-hint">' + ICON.chevronL + '</span>' +
        '</div>' +
      '</div>';
  }

  // 최근 7일: 먹은 만큼 알약이 쌓이고, 날짜를 누르면 아래에 그날 기록이 나온다
  function weekCardHtml(med, doses, byDay, gaps) {
    var isCheck = med.type === 'check', t = todayKey(), week = detailWeek(), sel = state.daySel || t;
    var first = doses.length ? dateKey(doses[doses.length - 1].ts) : null;
    function count(keys) {
      return keys.reduce(function (s, k) { var n = (byDay[k] || []).length; return s + (isCheck ? Math.min(1, n) : n); }, 0);
    }
    var n = count(week), before = week.map(function (k) { return addDays(k, -7); });
    var title = state.wkOff ? mdLabel(week[0]) + ' ~ ' + mdLabel(week[6]) : '최근 7일';
    var sum = isCheck ? '7일 중 ' + n + '일' : n + '번';
    var small = !isCheck && first && first <= before[6] ? '그 전 7일은 ' + count(before) + '번' : '';

    var most = 0;
    week.forEach(function (k) { most = Math.max(most, (byDay[k] || []).length); });
    var pill = most > 5 ? Math.max(4, Math.floor(75 / most) - 3) : 11, gap = most > 5 ? 3 : 4;
    var tall = isCheck ? 54 : Math.max(3, most) * (pill + gap) - gap;

    var cols = week.map(function (k) {
      var ds = byDay[k] || [], stack = '';
      if (isCheck) {
        stack = '<span class="pod' + (!ds.length && k === t ? ' wait' : '') + '">' +
          (ds.length ? '<span class="pod-in" data-k="p:' + k + '" data-in="lift">' + ICON.check + '</span>' : '') + '</span>';
      } else if (!ds.length) {
        stack = '<span class="none"></span>';
      } else {
        stack = ds.slice().reverse().map(function (d) {
          return '<span class="cap" data-k="w:' + esc(d.id) + '" data-in="drop" style="height:' + pill + 'px"></span>';
        }).join('');
      }
      return '<button class="wk-col" data-wkday="' + k + '" aria-label="' + mdLabel(k) + ' ' + ds.length + '번"' + (k === sel ? ' aria-pressed="true"' : '') + '>' +
          '<span class="wk-stack" style="height:' + tall + 'px;gap:' + gap + 'px">' + stack + '</span>' +
          '<span class="wk-d">' + ['일', '월', '화', '수', '목', '금', '토'][keyToDate(k).getDay()] + '</span>' +
          '<span class="wk-dd' + (k === sel ? ' on' : '') + '" data-ink="wd:' + k + '">' +
            (k === sel ? '<span class="wk-blob" data-k="wkb"></span>' : '') + keyToDate(k).getDate() + '</span>' +
        '</button>';
    }).join('');

    var rows = (byDay[sel] || []).map(function (d) { return detailRowHtml(d, 'day', gaps); }).join('');

    return '<div class="card wk-card" data-k="wk">' +
        '<div class="wk-head"><div data-k="wkh">' +
            '<div class="wk-t"><span data-k="wkt:' + title + '" data-in="side" data-out="side">' + title + '</span></div>' +
            '<div class="wk-n"><b data-k="wkn:' + sum + '" data-in="roll" data-out="roll">' + sum + '</b>' +
              (small ? '<small data-k="wks:' + small + '" data-in="fade">' + small + '</small>' : '') + '</div>' +
          '</div>' +
          '<div class="wk-nav">' +
            '<button data-wk="1" aria-label="이전 7일"' + (!first || week[0] <= first ? ' disabled' : '') + '>' + ICON.chevronL + '</button>' +
            '<button data-wk="-1" aria-label="다음 7일"' + (state.wkOff ? '' : ' disabled') + '>' + ICON.chevronR + '</button>' +
          '</div></div>' +
        '<div class="wk-clip" data-k="wkc" data-size="h">' +
          '<div class="wk" data-k="wkp:' + week[0] + '" data-in="page" data-out="page">' + cols + '</div></div>' +
        '<div class="day-box" data-k="db" data-size="h">' +
          '<div data-k="day:' + sel + '" data-in="side" data-out="side">' +
            '<div class="day-hd"><b>' + esc(fmtKeyShort(sel)) + '</b>' +
              '<button class="text-btn" id="dose-add-btn" data-k="dab" data-in="fade">+ 기록 추가</button></div>' +
            rows +
            (rows ? '' : '<div class="empty-day" data-k="none">' +
              (sel === t ? '오늘은 아직 안 드셨어요' : '이날은 안 드셨어요') + '</div>') +
          '</div></div>' +
      '</div>';
  }

  // 전체 기록 — 접어 두고, 펼치면 월 칩 + '더 보기'로 나눠 보여준다
  function histCardHtml(doses, gaps) {
    if (!doses.length) return '';
    var body = '';
    if (state.histOpen) {
      // 월별 집계 (최근 달부터). 읽기만 하고 기록은 건드리지 않음
      var order = [], cnt = {};
      doses.forEach(function (d) {
        var mk = dateKey(d.ts).slice(0, 7); // 'YYYY-MM'
        if (cnt[mk] == null) { cnt[mk] = 0; order.push(mk); }
        cnt[mk]++;
      });
      // 선택된 달이 사라졌으면(기록 삭제 등) 전체로 되돌림
      var selMk = state.histMonth || 'all';
      if (selMk !== 'all' && cnt[selMk] == null) selMk = 'all';
      var shown = selMk === 'all' ? doses : doses.filter(function (d) { return dateKey(d.ts).slice(0, 7) === selMk; });
      var page = shown.slice(0, state.histLimit || HIST_PAGE), rest = shown.length - page.length;
      var chip = function (key, label, n) {
        return '<button class="mchip' + (selMk === key ? ' active' : '') + '" data-hmon="' + key + '" data-ink="mc:' + key + '">' + label +
          '<span class="n" data-ink="mn:' + key + '">' + n + '</span></button>';
      };
      body = '<div data-k="allin">' +
          '<div class="mchips" data-k="mchips">' + chip('all', '전체', doses.length) +
            order.map(function (mk) { return chip(mk, Number(mk.slice(5)) + '월', cnt[mk]); }).join('') + '</div>' +
          page.map(function (d) { return detailRowHtml(d, 'all', gaps); }).join('') +
          (rest > 0 ? '<button class="more-btn" id="hist-more" data-k="more" data-in="fade">더 보기' +
            '<span class="rest">남은 ' + rest + '건</span></button>' : '') +
        '</div>';
    }
    return '<div class="card hist-card" data-k="hist">' +
        '<button class="all-btn' + (state.histOpen ? ' open' : '') + '" id="hist-toggle" aria-expanded="' + !!state.histOpen + '">' +
          '전체 기록 ' + doses.length + '번 ' + ICON.chevron + '</button>' +
        '<div class="all-box" data-k="allb" data-size="h">' + body + '</div>' +
      '</div>';
  }

  function renderMedDetail() {
    var med = medById(state.detailMedId);
    if (!med) { go('home'); return; }
    app.className = 'no-nav';
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } // 직접 재호출 시 이전 타이머 정리

    var todays = todayDosesForMed(med.id);
    var isCheck = med.type === 'check';
    var doses = dosesForMed(med.id).sort(function (a, b) { return b.ts - a.ts; }); // 최신순
    var byDay = {}, gaps = {};
    doses.forEach(function (d, i) {
      var k = dateKey(d.ts), prev = doses[i + 1];
      (byDay[k] = byDay[k] || []).push(d);
      if (isCheck || !prev) return; // 매일 약은 간격이 뜻이 없다
      gaps[d.id] = d.ts - prev.ts < DAY_MS ? fmtElapsed(d.ts - prev.ts).replace('방금', '바로') + ' 만에'
        : diffDays(dateKey(prev.ts), k) + '일 만에';
    });

    // 상세 상단: 간격 트래커면 대형 히어로 링(버튼 내장), 복용 체크면 상태+버튼
    var topCard;
    if (isCheck) {
      var crD = computeCheckRing(med); // '마지막 복용 + 24시간' 기준 (자정과 무관)
      var checkBtn = todays.length
        ? '<button class="pill-btn check-log-full done" disabled data-k="lb:done" data-in="fade">' + ICON.check + '오늘 드셨어요!</button>'
        : (crD.active && !crD.canLog
            ? '<button class="pill-btn check-log-full" disabled data-k="lb:wait" data-in="fade">' + ICON.pillPlus + '먹었어요</button>'
            : '<button class="pill-btn check-log-full" id="detail-log" data-k="lb:go" data-in="fade">' + ICON.pillPlus + '먹었어요</button>');
      var heroD = crD.active
        ? heroRingHtml(crD.frac, 'on:' + crD.last.id,
            '<div class="hero-label">다음 복용까지</div>' +
            '<div class="hero-big" id="chero-count">' + fmtHM(crD.remainMs) + '</div>' +
            '<div class="hero-sub">' + esc(fmtWhenKo(crD.nextAt)) + ' 예정</div>')
        : heroRingHtml(0, 'off', '<div class="hero-label solo">복용 전</div><div class="hero-sub">오늘 아직 안 드셨어요</div>');
      topCard = heroD + gaugeHtml(med, todays.length) + '<div class="log-slot" data-k="ls">' + checkBtn + '</div>';
    } else {
      topCard = buildDetailHero(med) + gaugeHtml(med, todays.length);
    }

    app.innerHTML =
      '<div class="back-head">' +
        '<button id="back" aria-label="뒤로">←</button>' +
        '<div class="bh-titlerow">' +
          '<h1>' + esc(med.name) + '</h1>' +
        '</div>' +
      '</div>' +
      '<div class="card detail-hero-card" data-k="top">' + topCard + '</div>' +
      weekCardHtml(med, doses, byDay, gaps) +
      histCardHtml(doses, gaps) +
      '<div class="med-manage" data-k="manage">' +
        '<button class="pill-btn secondary" id="edit-med-info">' + ICON.edit + '복용 정보 수정</button>' +
        '<button class="pill-btn danger-outline" id="delete-med">' + ICON.trash + '약 삭제</button>' +
      '</div>';

    document.getElementById('back').addEventListener('click', function () { go('home'); });

    // 7일 넘기기 / 날짜 고르기 — 보기 범위만 바꾸고 기록엔 손대지 않음
    app.querySelectorAll('[data-wk]').forEach(function (b) {
      b.addEventListener('click', function () {
        var step = Number(b.getAttribute('data-wk'));
        state.wkOff = Math.max(0, state.wkOff + step);
        // 넘긴 7일에서 마지막으로 먹은 날을 바로 보여준다
        var w = detailWeek();
        state.daySel = !state.wkOff ? null : (w.slice().reverse().find(function (k) { return byDay[k]; }) || w[6]);
        redrawDetail({ dir: step > 0 ? -1 : 1 });
      });
    });
    app.querySelectorAll('[data-wkday]').forEach(function (b) {
      b.addEventListener('click', function () {
        var k = b.getAttribute('data-wkday'), cur = state.daySel || todayKey();
        if (k === cur) return;
        state.daySel = k;
        redrawDetail({ dir: k > cur ? 1 : -1 });
      });
    });

    var histBtn = document.getElementById('hist-toggle');
    if (histBtn) histBtn.addEventListener('click', function () {
      state.histOpen = !state.histOpen;
      if (!state.histOpen) { state.histMonth = 'all'; state.histLimit = 0; }
      redrawDetail();
      var arrow = app.querySelector('#hist-toggle .lucide');
      if (arrow && !still()) run(arrow, [{ offset: 0, transform: 'rotate(' + (state.histOpen ? 0 : 180) + 'deg)' }]);
    });
    app.querySelectorAll('[data-hmon]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.histMonth = b.getAttribute('data-hmon');
        state.histLimit = 0; // 달을 바꾸면 처음부터
        redrawDetail();
      });
    });
    var moreBtn = document.getElementById('hist-more');
    if (moreBtn) moreBtn.addEventListener('click', function () {
      state.histLimit = (state.histLimit || HIST_PAGE) + HIST_PAGE;
      redrawDetail();
    });

    var detailLogBtn = document.getElementById('detail-log');
    if (detailLogBtn) {
      detailLogBtn.addEventListener('click', function () {
        logDose(med.id);
        state.wkOff = 0; state.daySel = null;
        redrawDetail({ logged: true });
        detailLogged();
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
    bindRowSwipe(app);
    app.querySelectorAll('[data-md-edit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        closeAllSwipe();
        openDoseEdit(btn.getAttribute('data-md-edit'), redrawDetail);
      });
    });
    app.querySelectorAll('[data-md-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        removeDose(btn.getAttribute('data-md-del'));
        redrawDetail();
      });
    });
    // 지난 복용 기록을 날짜·시각을 골라 직접 추가
    document.getElementById('dose-add-btn').addEventListener('click', function () {
      var v = { key: state.daySel || todayKey() }, first = hmOf(usualTime(med, v.key));
      v.h = first.h; v.m = first.m;
      openInput({
        title: '기록 추가', v: v, time: true,
        sub: function () { return med.name; },
        usual: function (v) { return usualTime(med, v.key); },
        label: function (v) { return hmText(v) + '으로 기록'; },
        stop: notYet,
        onSave: function (v) {
          addDoseAt(med.id, pickedTs(v));
          // 방금 넣은 날이 보이도록 그 주로 옮긴다
          var off = Math.floor(diffDays(v.key, todayKey()) / 7), was = state.wkOff;
          state.wkOff = off;
          state.daySel = v.key === todayKey() ? null : v.key;
          redrawDetail({ dir: off === was ? 0 : (off > was ? -1 : 1) });
        }
      });
    });

    // 대기 중일 때만 히어로 카운트다운을 매초 갱신 (복용 가능/최대 땐 멈춤)
    if (!isCheck) {
      var s0 = computeInterval(med);
      if (!s0.ready && !s0.reached) {
        tickTimer = setInterval(function () {
          if (state.screen !== 'medDetail') { clearInterval(tickTimer); return; }
          var s = computeInterval(med);
          var el = document.getElementById('hero-count');
          if (s.ready || s.reached || !el) {
            redrawDetail(); // 대기 → 복용 가능으로 전환된 순간 1회 전체 갱신
            return;
          }
          // 유예 시간 진입 → 버튼을 활성화하기 위해 한 번 갱신
          var hb = document.querySelector('.hero-log');
          if (s.nearReady && hb && hb.disabled) { redrawDetail(); return; }
          el.textContent = fmtCountdown(s.remainMs);
        }, 1000);
      }
    } else {
      // 체크 약 24시간 파이 링 카운트다운 매초 갱신 (자정을 넘겨도 이어짐)
      var detailDay = todayKey();
      tickTimer = setInterval(function () {
        if (state.screen !== 'medDetail') { clearInterval(tickTimer); return; }
        if (todayKey() !== detailDay) { redrawDetail(); return; } // 날짜 바뀜 → 집계·버튼 갱신
        var crk = computeCheckRing(med);
        var el = document.getElementById('chero-count');
        if (!crk.active) {
          if (el) redrawDetail(); // 24시간 경과 → 복용 가능 상태로 전환
          return;
        }
        // 유예 시간 진입 → 버튼 활성화를 위해 한 번 갱신
        var cb = document.querySelector('.check-log-full');
        if (crk.canLog && cb && cb.disabled && !cb.classList.contains('done')) { redrawDetail(); return; }
        if (el) el.textContent = fmtHM(crk.remainMs);
      }, 1000);
    }
  }

  function sweepRing(ms) { // 링이 0에서 지금 값까지 차오른다
    var hero = app.querySelector('.hero-ring'), svg = hero && hero.querySelector('svg');
    var to = hero ? Number(hero.getAttribute('data-frac')) : 0;
    if (!svg || !to) return;
    tween(ms, function (e) {
      if (!svg.isConnected) return false;
      svg.innerHTML = pieShapes(to * e);
    });
  }
  function detailIn() {
    sweepRing(1150);
    app.querySelectorAll('.slot .cap').forEach(function (el, i) {
      run(el, [{ offset: 0, transform: 'translateX(-101%)' }], { duration: 720, delay: 380 + i * 60 });
    });
    app.querySelectorAll('.wk-col').forEach(function (col, i) {
      col.querySelectorAll('.cap').forEach(function (el, j) {
        run(el, [{ offset: 0, opacity: 0, transform: 'translateY(-34px)' }], { duration: 820, delay: 300 + i * 38 + j * 62, easing: BOUNCE });
      });
      var pod = col.querySelector('.pod-in');
      if (pod) run(pod, [{ offset: 0, transform: 'translateY(101%)' }], { duration: 760, delay: 320 + i * 48 });
    });
    var blob = app.querySelector('.wk-blob');
    if (blob) run(blob, [{ offset: 0, opacity: 0, transform: 'scale(.5)' }], { duration: 620, delay: 420, easing: BOUNCE });
  }
  function detailLogged() { // '먹었어요' — 링이 새로 차오르고 가운데에 체크가 그려졌다가 시각으로 바뀐다
    var hero = app.querySelector('.hero-ring');
    if (!hero || still()) return;
    sweepRing(1000);
    var mark = document.createElement('div');
    mark.className = 'hero-mark';
    mark.setAttribute('aria-hidden', 'true');
    mark.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path pathLength="1" d="M4 12l5 5L20 6"/></svg>';
    hero.appendChild(mark);
    run(mark.querySelector('path'), [{ strokeDasharray: '1 1.2', strokeDashoffset: 1 }, { strokeDasharray: '1 1.2', strokeDashoffset: 0 }],
      { duration: 560, delay: 140, easing: 'cubic-bezier(.45, 0, .2, 1)' });
    run(mark, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(1.06)' }],
      { duration: 260, delay: 860, easing: 'ease' }, function () { mark.remove(); });
  }

  /* ===== 달력 ===== */
  function redrawCalendar(o) { glide(renderCalendar, o); }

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
        ciText = '다음 생리 예정일 ' + esc(dayLabel(stats.nextStart)) + ' (' + ddLabel + ')';
      } else {
        ciText = '생리 기록 · 예측 보기';
      }
      html += '<button class="cycle-info" id="open-period" data-k="ci"><span class="dot"></span>' +
        '<span data-k="cit:' + ciText + '" data-in="fade">' + ciText + '</span><span class="ci-arrow">›</span></button>';
    }

    var ym = y + '-' + pad2(m + 1);
    html += '<div class="card cal-card" data-k="cal">' +
      '<div class="cal-head" data-k="calh">' +
        '<button id="cal-prev" aria-label="이전 달">‹</button>' +
        '<div class="cal-title" data-k="calt:' + ym + '" data-in="side" data-out="side">' + y + '년 ' + (m + 1) + '월</div>' +
        '<button id="cal-next" aria-label="다음 달">›</button>' +
      '</div>' +
      '<div class="cal-grid cal-wds">' + ['일', '월', '화', '수', '목', '금', '토'].map(function (w) {
        return '<div class="cal-wd">' + w + '</div>';
      }).join('') + '</div>' +
      '<div class="cal-clip" data-k="calc" data-size="h">' +
      '<div class="cal-grid" data-k="calg:' + ym + '" data-in="page" data-out="page">';

    for (var b = 0; b < startWd; b++) html += '<button class="cal-day" disabled></button>';
    for (var day = 1; day <= daysInMonth; day++) {
      var k = ym + '-' + pad2(day);
      var cls = 'cal-day';
      if (k === tk) cls += ' today';
      if (periodSet[k]) cls += ' period';
      else if (spottingSet[k]) cls += ' spotting';
      else if (predSet[k]) cls += ' pred';
      else if (ovulSet[k]) cls += ' ovul';
      else if (fertileSet[k]) cls += ' fertile';
      if (doseCount[k]) cls += ' dosed'; // 약 먹은 날 — 얇은 회색 테두리
      if (k === state.selKey) cls += ' sel';
      var cnt = doseCount[k] ? (doseCount[k] > 9 ? '9+' : doseCount[k]) : '';
      html += '<button class="' + cls + '" data-day="' + k + '" data-ink="d:' + k + '">' +
        // 고른 날의 검은 원은 날짜 아래에 따로 깔려 있어서, 다른 날을 누르면 미끄러져 간다
        (k === state.selKey ? '<span class="cal-blob" data-k="calb" data-ink="calb"></span>' : '') + day +
        (cnt ? '<span class="cal-cnt" data-k="n:' + k + ':' + cnt + '" data-in="pop" data-out="pop">' + cnt + '</span>' : '') +
        '</button>';
    }
    html += '</div></div>';
    var hasSpotting = Object.keys(spottingSet).length > 0;
    var hasPeriod = Object.keys(periodSet).length > 0;
    var hasDose = Object.keys(doseCount).length > 0;
    var showPeriodLegend = periodOn && (hasPeriod || hasSpotting || (stats && stats.avgCycle));
    if (hasDose || showPeriodLegend) {
      var legend = '<div class="cal-legend" data-k="call">';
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

    html += dayPanelHtml(state.selKey, periodOn, periodSet, spottingSet, stats);
    html += bottomNavHtml('calendar');
    app.innerHTML = html;

    function turn(step) {
      var d = new Date(state.calY, state.calM + step, 1);
      state.calY = d.getFullYear(); state.calM = d.getMonth();
      redrawCalendar({ dir: step });
    }
    document.getElementById('cal-prev').addEventListener('click', function () { turn(-1); });
    document.getElementById('cal-next').addEventListener('click', function () { turn(1); });
    app.querySelectorAll('[data-day]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var from = state.selKey;
        state.selKey = btn.getAttribute('data-day');
        state.chipOpen = null;
        redrawCalendar({ dir: state.selKey > from ? 1 : (state.selKey < from ? -1 : 0) });
      });
    });
    var openPeriod = document.getElementById('open-period');
    if (openPeriod) {
      openPeriod.addEventListener('click', function () { go('period'); });
    }
    bindDayPanel();
    bindBottomNav();
  }

  // 날짜 제목 아래 한 줄: 그날이 주기의 어디쯤인지
  function dayPhase(key, periodSet, spottingSet, stats) {
    var ep = stats && stats.episodes.filter(function (e) { return e.start <= key; }).pop();
    var nth = ep ? diffDays(ep.start, key) + 1 : 0;
    if (periodSet[key]) return { cls: 'period', text: '생리 ' + nth + '일째' };
    if (spottingSet[key]) return { cls: 'spotting', text: '부정출혈' };
    var mk = cycleMarks(stats, key, key);
    if (mk.pred[key]) return { cls: 'pred', text: '생리 예정' };
    if (mk.ovul[key]) return { cls: 'ovul', text: '배란 예정일' };
    if (mk.fertile[key]) return { cls: 'fertile', text: '가임기' };
    // 오래 기록하지 않았으면 '주기 120일째' 같은 말은 뜻이 없다
    if (!nth || nth > 60 || (key > todayKey() && nth > stats.avgCycle)) return null;
    return { cls: '', text: '주기 ' + nth + '일째' };
  }

  // 이 약을 그날 빠뜨렸는지. '복용 체크'에는 월 1회 약도 있어서, 기록 간격을 보고
  // 거의 매일 먹던 약일 때만, 그리고 바로 앞 7일 안에 먹은 적이 있을 때만 그렇다고 본다
  function missedCheck(med, key) {
    if (med.type !== 'check' || key > todayKey()) return false;
    var days = {}, near = false;
    dosesForMed(med.id).forEach(function (d) { days[dateKey(d.ts)] = true; });
    var list = Object.keys(days).sort().slice(-15);
    if (list.length < 3) return false;
    var gaps = list.slice(1).map(function (k, i) { return diffDays(list[i], k); }).sort(function (a, b) { return a - b; });
    if (gaps[Math.floor(gaps.length / 2)] > 1) return false;
    for (var i = 1; i <= 7; i++) near = near || !!days[addDays(key, -i)];
    return near;
  }
  // 지난 날의 빈칸을 채울 때 넣어 둘 시각: 매일 알림 시각 → 최근에 먹은 시각 → 지금
  function usualTime(med, key) {
    if (med && key !== todayKey()) {
      if (med.alarmMode === 'daily') return alarmTime(med);
      var last = lastDoseForMed(med.id);
      if (last) return timeInputValue(last.ts);
    }
    return timeInputValue(Date.now());
  }

  function dayPanelHtml(key, periodOn, periodSet, spottingSet, stats) {
    var meds = getMeds();
    var medMap = {};
    meds.forEach(function (mm) { medMap[mm.id] = mm; });

    var byMed = {}, gone = [];
    getDoses().filter(function (d) { return dateKey(d.ts) === key; })
      .sort(function (a, b) { return a.ts - b.ts; })
      .forEach(function (d) {
        if (!byMed[d.medId]) { byMed[d.medId] = []; if (!medMap[d.medId]) gone.push(d.medId); }
        byMed[d.medId].push(d);
      });

    var phase = periodOn ? dayPhase(key, periodSet, spottingSet, stats) : null;
    var toggle = function (attr, cls, on, name) {
      return '<button class="period-toggle' + cls + (on ? ' on' : '') + '" ' + attr +
        ' data-k="' + attr + ':' + on + '" data-in="fade">' + (on ? name + ' 지우기' : '+ ' + name) + '</button>';
    };
    var html = '<section class="card day-panel" data-k="dp">' +
      '<div data-k="dph" data-size="h"><div class="dp-head">' +
        '<div data-k="dpt:' + key + '" data-in="side" data-out="side">' +
          '<div class="dp-title">' + esc(fmtKeyShort(key)) + '</div>' +
          (phase ? '<div class="dp-sub ' + phase.cls + '" data-k="dps:' + phase.text + '" data-in="fade">' + phase.text + '</div>' : '') +
        '</div>' +
        (periodOn
          ? '<div class="dp-toggles" data-k="dpg">' +
              toggle('data-period-toggle', '', !!periodSet[key], '생리') +
              toggle('data-spotting-toggle', ' spot', !!spottingSet[key], '부정출혈') +
            '</div>'
          : '') +
      '</div></div>';

    // 약별로 묶어서 — 먹은 시각은 칩, 누르면 수정·삭제가 펼쳐진다
    var rows = meds.concat(gone.map(function (id) { return { id: id, name: '삭제된 약', gone: true }; })).map(function (med) {
      var ds = byMed[med.id], id = esc(med.id), side = '', body = '';
      if (!ds && !missedCheck(med, key)) return '';
      if (!ds) {
        side = '<span class="m-ct" data-k="mt:' + id + ':0" data-in="fade">' + (key === todayKey() ? '아직' : '기록 없음') + '</span>' +
          '<button class="m-fill" data-fill="' + id + '" data-k="mf:' + id + '" data-in="fade">+ 기록</button>';
      } else {
        var isCheck = med.type === 'check';
        side = med.gone ? '' : (isCheck
          ? '<span class="m-ok" data-k="mo:' + id + '" data-in="pop">' + ICON.check + '완료</span>'
          : '<span class="m-ct" data-k="mt:' + id + ':' + ds.length + '" data-in="roll" data-out="roll">' + ds.length +
            (med.maxPerDay ? ' / ' + med.maxPerDay : '') + esc(med.unit || '회') + '</span>');
        body = '<div class="chips">' + ds.map(function (d) {
          var did = esc(d.id), open = state.chipOpen === d.id;
          return '<span class="tchip' + (open ? ' open' : '') + '" data-k="c:' + did + '" data-size="w" data-in="pop" data-out="pop">' +
              '<button class="t-main" data-chip="' + did + '" aria-expanded="' + open + '"><i class="cap"></i>' + esc(fmtTimeKoMin(d.ts)) + '</button>' +
              '<span class="t-more"' + (open ? '' : ' inert') + '>' +
                '<button data-dp-edit="' + did + '">수정</button><button class="del" data-dp-del="' + did + '">삭제</button>' +
              '</span></span>';
        }).join('') + '</div>';
      }
      return '<div class="mrow' + (ds ? '' : ' miss') + '" data-k="m:' + id + '">' +
          '<div class="mrow-h"><span class="m-nm" data-ink="m:' + id + '">' + esc(med.name) + '</span>' + side + '</div>' + body +
        '</div>';
    }).join('');
    html += '<div data-k="dpl" data-size="h"><div class="dp-list" data-k="dpd:' + key + '" data-in="side" data-out="side">' +
      (rows || '<p class="dp-empty" data-k="dpe">' + (key > todayKey() ? '아직 오지 않은 날이에요.' : '이날 복용 기록이 없어요.') + '</p>') +
      '</div></div>';

    // 이 날짜로 복용 기록 추가 — 미래 날짜엔 버튼을 아예 두지 않는다
    // (눌리지 않는 버튼을 보여주지 않기 위해)
    return html + (meds.length && key <= todayKey()
      ? '<button class="text-btn dp-add-btn" id="cal-dose-add" data-k="cdb" data-in="fade">+ 복용 기록 추가</button>'
      : '') + '</section>';
  }

  function bindDayPanel() {
    var toggle = app.querySelector('[data-period-toggle]');
    if (toggle) {
      toggle.addEventListener('click', function () {
        togglePeriodDay(state.selKey);
        redrawCalendar();
      });
    }
    var spotToggle = app.querySelector('[data-spotting-toggle]');
    if (spotToggle) {
      spotToggle.addEventListener('click', function () {
        toggleSpottingDay(state.selKey);
        redrawCalendar();
      });
    }
    function openForm(medId) {
      var meds = getMeds(), v = { chip: medId || meds[0].id, key: state.selKey };
      var usual = function (v) { return usualTime(medById(v.chip), v.key); }, first = hmOf(usual(v));
      v.h = first.h; v.m = first.m;
      openInput({
        title: '기록 추가', v: v, chips: meds, fixedDate: true, time: true, usual: usual,
        sub: function (v) { return fmtKeyShort(v.key); },
        label: function (v) { return hmText(v) + '으로 기록'; },
        stop: notYet,
        onSave: function (v) {
          addDoseAt(v.chip, pickedTs(v));
          state.chipOpen = null;
          redrawCalendar();
        }
      });
    }
    var calAdd = document.getElementById('cal-dose-add');
    if (calAdd) calAdd.addEventListener('click', function () { openForm(); });
    app.querySelectorAll('[data-fill]').forEach(function (btn) { // 빠뜨린 날 바로 채우기
      btn.addEventListener('click', function () { openForm(btn.getAttribute('data-fill')); });
    });

    app.querySelectorAll('[data-chip]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-chip');
        state.chipOpen = state.chipOpen === id ? null : id;
        redrawCalendar();
      });
    });
    app.querySelectorAll('[data-dp-edit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        openDoseEdit(btn.getAttribute('data-dp-edit'), function () {
          state.chipOpen = null;
          redrawCalendar();
        });
      });
    });
    app.querySelectorAll('[data-dp-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        removeDose(btn.getAttribute('data-dp-del'));
        state.chipOpen = null;
        redrawCalendar();
      });
    });
  }

  function calendarIn() {
    app.querySelectorAll('.cal-cnt').forEach(function (el, i) {
      run(el, [{ offset: 0, opacity: 0, transform: 'scale(.4)' }], { duration: 560, delay: 280 + Math.min(i, 30) * 16, easing: BOUNCE });
    });
    var blob = app.querySelector('.cal-blob');
    if (blob) run(blob, [{ offset: 0, opacity: 0, transform: 'scale(.4)' }], { duration: 640, delay: 320, easing: BOUNCE });
    app.querySelectorAll('.tchip').forEach(function (el, i) {
      run(el, [{ offset: 0, opacity: 0, transform: 'scale(.85)' }], { duration: 560, delay: 380 + Math.min(i, 8) * 45 });
    });
  }

  /* ===== 생리 주기 화면 (달력에서 진입) ===== */
  function redrawPeriod() {
    var from = ringNow;
    glide(renderPeriod);
    var to = ringNow;
    // 기록이 바뀌어 예측이 달라졌으면 링도 옛 모양에서 새 모양으로 흐른다
    if (from && to && JSON.stringify(from) !== JSON.stringify(to)) {
      tween(620, function (e) {
        var mid = {};
        Object.keys(to).forEach(function (p) { mid[p] = from[p] + (to[p] - from[p]) * e; });
        return paintRing(mid, mid.len);
      });
    }
  }

  /* ----- 주기 링 -----
     1일째가 12시, 시계방향. 끝이 둥근 만큼 안쪽으로 줄여 그려야 날짜 칸에 딱 맞고
     옆 구간과도 겹치지 않는다 */
  var RING_R = 90, RING_W = 15, ringNow = null;
  function ringShape(stats) {
    if (!stats || !stats.avgCycle) return null;
    var last = stats.episodes[stats.episodes.length - 1], len = stats.avgCycle;
    var ov = diffDays(stats.lastStart, stats.ovulation) + 1, f0 = Math.max(1, ov - 5);
    return {
      len: len,
      per: Math.min(len, diffDays(last.start, last.end) + 1),
      ov: Math.max(1, ov),
      f0: f0,
      fn: Math.max(0, ov + 1 - f0 + 1),
      day: Math.max(0.5, Math.min(len, diffDays(stats.lastStart, todayKey()) + 0.5)) // 오늘 칸의 한가운데
    };
  }
  function paintRing(s, upto) { // upto일째까지만 채운 모습
    var box = app.querySelector('.cring');
    if (!box) return false;
    var round = 2 * Math.PI * RING_R, day = Math.min(upto, s.day);
    function arc(cls, from, n) {
      var el = box.querySelector(cls), full = Math.max(0, Math.min(n, upto - from + 1)) / s.len * round;
      var w = Math.min(RING_W, full); // 처음엔 작은 점에서 자라난다
      el.setAttribute('stroke-width', w.toFixed(2));
      el.setAttribute('stroke-dasharray', Math.max(0.01, full - w).toFixed(2) + ' ' + (round * 2).toFixed(2));
      el.setAttribute('stroke-dashoffset', (-((from - 1) / s.len * round + w / 2)).toFixed(2));
    }
    arc('.a-pass', 1, day);
    arc('.a-fer', s.f0, s.fn);
    arc('.a-ovu', s.ov, 1);
    arc('.a-per', 1, s.per);
    box.querySelector('.now').setAttribute('transform', 'rotate(' + (day / s.len * 360).toFixed(2) + ' 100 100)');
  }

  // 링 가운데 글자 — 아래 칸(다음 생리·배란·가임기)에서 고른 것
  function ringTextHtml(stats) {
    var f = state.cycFocus, t = todayKey(), k, v, s;
    function num(n, unit) { return '<span data-num>' + n + '</span>' + (unit ? '<small>' + unit + '</small>' : ''); }
    if (f === 'ovu') {
      var o = diffDays(t, stats.ovulation);
      k = '배란 예정일'; s = esc(dayLabel(stats.ovulation));
      v = o > 0 ? 'D-' + num(o) : (o === 0 ? '오늘' : num(-o, '일 지남'));
    } else if (f === 'fer') {
      var a = diffDays(t, stats.fertileStart), b = diffDays(t, stats.fertileEnd);
      k = '가임기'; s = spanLabel(stats.fertileStart, stats.fertileEnd);
      v = a > 0 ? 'D-' + num(a) : (b > 0 ? num(b, '일 남음') : (b === 0 ? '<small>오늘까지</small>' : num(-b, '일 지남')));
    } else {
      var d = diffDays(t, stats.nextStart);
      k = d >= 0 ? '다음 생리까지' : '예정일에서'; s = '주기 ' + (diffDays(stats.lastStart, t) + 1) + '일째';
      v = d > 0 ? num(d, '일') : (d === 0 ? '오늘' : num(-d, '일 지남'));
    }
    return '<div class="cring-c" data-k="cc:' + f + '"><div class="c-k">' + k + '</div><div class="c-v">' + v + '</div><div class="c-s">' + s + '</div></div>';
  }
  function spanLabel(a, b) { // '12월 20일~26일' — 달이 바뀌면 뒤쪽에도 달을 붙인다
    return mdLabel(a) + '~' + (a.slice(0, 7) === b.slice(0, 7) ? Number(b.slice(8)) + '일' : mdLabel(b));
  }

  function renderPeriod() {
    app.className = 'no-nav';
    var stats = cycleStats();
    var eps = stats ? stats.episodes : [];
    var tk = todayKey();
    ringNow = ringShape(stats);

    var html =
      '<div class="back-head">' +
        '<button id="back" aria-label="뒤로">←</button>' +
        '<h1>생리 주기</h1>' +
      '</div>';

    // 예측 요약
    if (ringNow) {
      var tile = function (key, cls, name, val) {
        return '<button class="' + cls + (state.cycFocus === key ? ' on' : '') + '" data-focus="' + key + '">' +
          '<span class="t-k"><i></i>' + name + '</span><span class="t-v">' + val + '</span></button>';
      };
      html +=
        '<div class="card cyc-card" data-k="cyc">' +
          '<div class="cring f-' + state.cycFocus + '" data-k="cr">' +
            '<svg viewBox="0 0 200 200" aria-hidden="true"><g transform="rotate(-90 100 100)">' +
              '<circle class="a-track" cx="100" cy="100" r="' + RING_R + '" stroke-width="' + RING_W + '"/>' +
              ['pass', 'fer', 'ovu', 'per'].map(function (c) {
                return '<circle class="arc a-' + c + '" cx="100" cy="100" r="' + RING_R + '"/>';
              }).join('') +
              '<g class="now"><circle cx="' + (100 + RING_R) + '" cy="100" r="10"/></g>' +
            '</g></svg>' + ringTextHtml(stats) +
          '</div>' +
          '<div class="tri">' +
            tile('per', 'per', '다음 생리', mdLabel(stats.nextStart)) +
            tile('ovu', 'ovu', '배란 예정', mdLabel(stats.ovulation)) +
            tile('fer', 'fer', '가임기', spanLabel(stats.fertileStart, stats.fertileEnd)) +
          '</div>' +
          '<p class="cyc-note">' +
            (stats.estimated
              ? '기록이 한 번뿐이라 설정한 주기 ' + stats.avgCycle + '일로 계산했어요. 다음 생리를 기록하면 실제 간격으로 바뀝니다. '
              : '최근 기록 평균으로 계산한 추정치예요. ') +
            '피임·임신 계획의 근거로 쓰지 마세요.</p>' +
        '</div>';
    } else {
      html +=
        '<div class="cycle-info" data-k="cyc0"><span class="dot"></span>생리를 한 번 기록하면 다음 예정일을 계산해요</div>';
    }

    html += '<button class="pill-btn secondary" id="p-add" data-k="pa">+ 지난 기록 추가 (생리·부정출혈)</button>';

    // 기록 목록 — 생리(예측 대상) + 부정출혈(별도)을 합쳐 최근순. 밀거나 누르면 수정·삭제
    var spots = spottingEpisodes(), rows = [], cycles = [];
    eps.forEach(function (ep, i) { if (eps[i + 1]) cycles.push(diffDays(ep.start, eps[i + 1].start)); });
    // 막대 눈금: 가장 긴 주기를 끝까지. 몇 달 비운 기록 하나 때문에 나머지가 짧아지지 않게 45일에서 자른다
    var scale = Math.max.apply(null, cycles.map(function (n) { return Math.min(n, 45); }).concat(stats ? [stats.avgCycle] : [28]));
    function pct(n) { return Math.max(0, Math.min(100, n / scale * 100)).toFixed(2) + '%'; }
    eps.forEach(function (ep, i) {
      var next = eps[i + 1], days = diffDays(ep.start, ep.end) + 1, passed = diffDays(ep.start, tk) + 1;
      var len = next ? diffDays(ep.start, next.start) : passed;
      var marks = spots.filter(function (s) { return s.start > ep.start && (!next || s.start < next.start) && diffDays(ep.start, s.start) < scale; });
      rows.push({
        kind: 'period', start: ep.start, end: ep.end,
        html: '<div class="rec-t"><b>' + esc(dayLabel(ep.start)) + '</b><span class="ep-badge period">' + days + '일간</span>' +
            (next ? '<span class="rec-len"><b>' + len + '</b>일 주기</span>'
              : (passed <= 60 ? '<span class="rec-len">지금 <b>' + passed + '</b>일째</span>' : '')) + '</div>' +
          '<div class="cbar"><i class="c-len" data-ink="cl:' + ep.start + '" data-ink-w style="width:' + pct(Math.max(len, days)) + '"></i>' +
            '<i class="c-per" data-ink="cp:' + ep.start + '" data-ink-w style="width:' + pct(days) + '"></i>' +
            marks.map(function (s) {
              return '<i class="c-spot" style="left:' + pct(diffDays(ep.start, s.start)) + ';width:' + pct(diffDays(s.start, s.end) + 1) + '"></i>';
            }).join('') + '</div>'
      });
    });
    spots.forEach(function (ep) {
      rows.push({
        kind: 'spotting', start: ep.start, end: ep.end,
        html: '<div class="rec-t"><b>' + esc(dayLabel(ep.start)) + '</b><span class="ep-badge spotting">부정출혈</span>' +
          '<span class="rec-len">' + (diffDays(ep.start, ep.end) + 1) + '일간</span></div>'
      });
    });
    rows.sort(function (a, b) { return a.start < b.start ? 1 : (a.start > b.start ? -1 : 0); });

    // 종류별로 모아 보기 (전체 / 생리 / 부정출혈)
    var nPeriod = 0, nSpot = 0;
    rows.forEach(function (r) { if (r.kind === 'spotting') nSpot++; else nPeriod++; });
    var filter = state.periodFilter || 'all';
    var shown = filter === 'all' ? rows : rows.filter(function (r) { return r.kind === filter; });

    var sum = '';
    if (ringNow) {
      var lo = Math.min.apply(null, cycles.slice(-6)), hi = Math.max.apply(null, cycles.slice(-6));
      sum = (stats.estimated ? '설정' : '평균') + ' ' + stats.avgCycle + '일 주기' +
        (!stats.estimated && lo !== hi ? '(' + lo + '~' + hi + ')' : '') + ' · ' + stats.avgLen + '일간';
    }
    html += '<div class="rec-head" data-k="rh"><b>기록</b>' +
      (sum ? '<span class="rec-sum" data-k="rs:' + sum + '" data-in="fade">' + sum + '</span>' : '') + '</div>';
    if (rows.length) {
      var fBtn = function (key, label, n, cls) {
        return '<button class="pf-chip' + (cls ? ' ' + cls : '') + (filter === key ? ' active' : '') +
          '" data-pfilter="' + key + '" data-ink="pf:' + key + '">' + label + '<span class="pf-n" data-ink="pn:' + key + '">' + n + '</span></button>';
      };
      html += '<div class="pf-row" data-k="pfr">' +
        fBtn('all', '전체', rows.length, '') +
        fBtn('period', '생리', nPeriod, 'period') +
        fBtn('spotting', '부정출혈', nSpot, 'spot') +
      '</div>';
    }
    if (!rows.length) {
      html += '<div class="empty" data-k="pe">아직 기록이 없어요.<br>달력에서 날짜를 누르거나 위 버튼으로 추가해 주세요.</div>';
    } else {
      html += '<div class="card rec-card" data-k="rc" data-size="h">' + (shown.map(function (r) {
        var key = r.kind + '|' + r.start + '|' + r.end;
        return '<div class="swipe-wrap row-swipe rec-wrap" data-k="r:' + r.kind + r.start + '">' +
            '<div class="swipe-actions">' +
              '<button class="sw-act edit" data-ep-edit="' + key + '">수정</button>' +
              '<button class="sw-act del" data-ep-del="' + key + '">삭제</button>' +
            '</div>' +
            '<div class="rec swipe-content" role="button" tabindex="0">' + r.html + '</div>' +
          '</div>';
      }).join('') || '<div class="empty" data-k="re">' + (filter === 'spotting' ? '부정출혈' : '생리') + ' 기록이 아직 없어요.</div>') + '</div>';
    }

    app.innerHTML = html;
    if (ringNow) paintRing(ringNow, ringNow.len);

    document.getElementById('back').addEventListener('click', function () { go('calendar'); });

    // 링에서 무엇을 볼지 — 링을 다시 그리지 않고 색과 가운데 글자만 바꾼다
    app.querySelectorAll('[data-focus]').forEach(function (b) {
      b.addEventListener('click', function () {
        var f = b.getAttribute('data-focus');
        if (state.cycFocus === f) return;
        state.cycFocus = f;
        glide(function () {
          var ring = app.querySelector('.cring');
          ring.className = 'cring f-' + f;
          ring.querySelector('.cring-c').remove();
          ring.insertAdjacentHTML('beforeend', ringTextHtml(stats));
          app.querySelectorAll('[data-focus]').forEach(function (x) { x.classList.toggle('on', x === b); });
        });
      });
    });

    // 기록 종류 필터 (전체/생리/부정출혈) — 보기만 바꿈, 데이터엔 영향 없음
    [].forEach.call(app.querySelectorAll('[data-pfilter]'), function (b) {
      b.addEventListener('click', function () {
        state.periodFilter = b.getAttribute('data-pfilter');
        redrawPeriod();
      });
    });

    // 기록 추가/수정 — 시작일 + 기간만 고르고 종료일은 저절로 정해진다
    function openPeriodForm(old) {
      var oldLen = old ? diffDays(old.start, old.end) + 1 : 0, lenSum = 0; eps.forEach(function (e) { lenSum += diffDays(e.start, e.end) + 1; });
      var marks = {};
      getSpottingDays().forEach(function (k) { marks[k] = 'spot'; });
      getPeriodDays().forEach(function (k) { marks[k] = 'period'; });
      openInput({
        title: old ? '기록 수정' : '지난 기록 추가', dateLabel: '시작일', marks: marks,
        days: Math.max(14, oldLen), // 최대 14일. 이미 더 길게 적힌 기록은 고쳐도 잘리지 않게
        chips: [{ id: 'period', name: '생리' }, { id: 'spotting', name: '부정출혈' }],
        v: {
          chip: old ? old.kind : 'period',
          key: old ? old.start : tk,
          days: oldLen || (eps.length ? Math.max(1, Math.min(14, Math.round(lenSum / eps.length))) : 5)
        },
        sub: function (v) { return v.days > 1 ? mdLabel(v.key) + ' ~ ' + mdLabel(addDays(v.key, v.days - 1)) : mdLabel(v.key) + ' 하루'; },
        label: function () { return old ? '수정 저장' : '저장'; },
        onSave: function (v) {
          // 시작일은 오늘 이전이어야 하지만, 진행 중인 주기는 종료일이 미래여도 기간을 그대로 인정
          var end = addDays(v.key, v.days - 1);
          // 수정이면 원래 종류의 기록을 먼저 지우고(종류 바꿔도 정상 이동), 선택한 종류로 추가
          if (old) {
            if (old.kind === 'spotting') removeSpottingRange(old.start, old.end);
            else removePeriodRange(old.start, old.end);
          }
          if (v.chip === 'spotting') addSpottingRange(v.key, end);
          else addPeriodRange(v.key, end);
          redrawPeriod();
        }
      });
    }
    document.getElementById('p-add').addEventListener('click', function () { openPeriodForm(null); });
    bindRowSwipe(app);
    app.querySelectorAll('[data-ep-edit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var p = btn.getAttribute('data-ep-edit').split('|'); // kind|start|end
        closeAllSwipe();
        openPeriodForm({ kind: p[0], start: p[1], end: p[2] });
      });
    });
    app.querySelectorAll('[data-ep-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var p = btn.getAttribute('data-ep-del').split('|'); // kind|start|end
        var label = p[0] === 'spotting' ? '부정출혈' : '생리';
        if (window.confirm('이 ' + label + ' 기록을 삭제할까요?')) {
          if (p[0] === 'spotting') removeSpottingRange(p[1], p[2]);
          else removePeriodRange(p[1], p[2]);
          redrawPeriod();
        }
      });
    });
  }

  function periodIn() {
    var s = ringNow;
    if (s) {
      var num = app.querySelector('.cring-c [data-num]'), to = num ? Number(num.textContent) : 0;
      var from = Math.max(to, s.len);
      tween(1350, function (e) {
        if (num && num.isConnected) num.textContent = Math.round(from + (to - from) * e);
        return ringNow === s ? paintRing(s, s.len * e) : false;
      });
    }
    app.querySelectorAll('.rec-wrap').forEach(function (row, i) {
      row.querySelectorAll('.c-len, .c-per').forEach(function (bar, j) {
        run(bar, [{ offset: 0, width: '16px' }], { duration: 860, delay: 420 + Math.min(i, 8) * 60 + j * 70 });
      });
      row.querySelectorAll('.c-spot').forEach(function (dot) {
        run(dot, [{ offset: 0, transform: 'scale(0)' }], { duration: 560, delay: 880 + Math.min(i, 8) * 60, easing: BOUNCE });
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

  /* ===== 약 고르기 창 =====
     자주 찾는 약과 기본 목록에서 고르거나, 없는 약은 쓴 이름 그대로 쓴다 */
  function openNamePicker(now, onPick, onType) {
    var favs = getFavorites(), all = comboList();
    var el = openShell('약 고르기', '<div class="np-list"></div>', '', 'np-sheet');
    el.querySelector('.rec-top').insertAdjacentHTML('afterend',
      '<div class="np-find">' + ICON.search +
        '<input type="text" autocomplete="off" autocorrect="off" spellcheck="false" enterkeyhint="done" aria-label="약 이름" ' +
          'placeholder="이름 검색 또는 직접 입력" value="' + esc(now) + '">' +
        '<button aria-label="지우기">' + ICON.close + '</button></div>');
    var input = el.querySelector('.np-find input'), clear = el.querySelector('.np-find button');
    var list = el.querySelector('.np-list'), body = el.querySelector('.sheet-body'), typed = false;

    function rowHtml(c, i) {
      var sub = c.type === 'check' ? '복용 체크' : c.intervalHours + '시간마다' + (c.maxPerDay ? ' · 하루 ' + c.maxPerDay + c.unit : '');
      return '<button class="np-row" data-np="' + i + '"><span><b>' + (i < favs.length ? '<i>★</i> ' : '') + esc(c.name) + '</b>' +
        '<small>' + esc(sub) + '</small></span>' + ICON.chevronR + '</button>';
    }
    function draw() { // 이미 있던 이름은 고치기 전까지 검색어로 치지 않는다
      var q = typed ? input.value.trim() : '', f = q.toLowerCase(), group = ['', ''], same = false;
      all.forEach(function (c, i) {
        if (f && c.name.toLowerCase().indexOf(f) < 0) return;
        if (c.name === q) same = true;
        group[i < favs.length ? 0 : 1] += rowHtml(c, i);
      });
      list.innerHTML = ['자주 찾는 약', '기본 목록'].map(function (t, g) {
        return group[g] ? '<div class="np-lab">' + t + '</div><div class="np-card">' + group[g] + '</div>' : '';
      }).join('') +
        (q && !same ? '<div class="np-card np-own"><button class="np-row" data-own><span><b>‘' + esc(q) + '’ 그대로 쓰기</b>' +
          '<small>목록에 없는 이름이에요</small></span>' + ICON.plus + '</button></div>' : '');
      clear.hidden = !input.value;
    }
    function own() {
      var q = input.value.trim();
      if (!q) return;
      closeInput();
      if (q !== now) onType(q);
    }
    input.addEventListener('input', function () { typed = true; body.scrollTop = 0; draw(); });
    input.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' || e.isComposing) return;
      e.preventDefault();
      own();
    });
    clear.addEventListener('click', function () { input.value = ''; typed = true; draw(); input.focus(); });
    list.addEventListener('click', function (e) {
      if (inputEl !== el) return;
      var b = e.target.closest('.np-row');
      if (!b) return;
      if (b.hasAttribute('data-own')) { own(); return; }
      closeInput();
      onPick(all[Number(b.getAttribute('data-np'))]);
    });
    // 목록을 굴리면 키보드를 내리고, 키보드가 떠 있는 동안엔 가려진 만큼 더 굴릴 수 있게
    body.addEventListener('touchmove', function () { input.blur(); }, { passive: true });
    var vv = window.visualViewport;
    function room() {
      if (inputEl !== el) { vv.removeEventListener('resize', room); return; }
      body.style.paddingBottom = Math.max(0, window.innerHeight - vv.height) + 'px';
    }
    if (vv) vv.addEventListener('resize', room);
    draw();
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

    // 약 이름: 누르면 '약 고르기' 창이 올라온다
    var nameFieldHtml =
      '<div class="form-field">' +
        '<label id="name-lab">약 이름</label>' +
        '<button type="button" class="name-btn" id="f-name" aria-labelledby="name-lab f-name"></button>' +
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

    // 약 이름: 고르면 나머지 칸이 채워지고, 직접 쓰면 이름만 바뀐다
    var nameBtn = document.getElementById('f-name'), nameVal = editing ? editing.name : '', filled = false;
    function setName(v) {
      nameVal = v;
      nameBtn.classList.toggle('empty', !v);
      nameBtn.innerHTML = (v ? '' : ICON.search) + '<span>' + esc(v || '약 고르기') + '</span>' + ICON.chevronR;
    }
    setName(nameVal);
    function fillFromCatalog(c) {
      setName(c.name);
      filled = true;
      document.getElementById('f-interval').value = c.intervalHours != null ? c.intervalHours : '';
      document.getElementById('f-max').value = c.maxPerDay != null ? c.maxPerDay : '';
      var unitSel = document.getElementById('f-unit');
      if (![].some.call(unitSel.options, function (o) { return o.value === c.unit; })) {
        unitSel.add(new Option(c.unit, c.unit));
      }
      unitSel.value = c.unit;
      setType(c.type || 'interval');
    }
    ['f-interval', 'f-max'].forEach(function (id) {
      document.getElementById(id).addEventListener('input', function () { filled = false; });
    });
    nameBtn.addEventListener('click', function () {
      openNamePicker(nameVal, fillFromCatalog, function (v) {
        setName(v);
        // 앞서 고른 약의 간격·최대가 다른 약에 그대로 남지 않게 비운다 (직접 고친 값은 둔다)
        if (filled && !editing) { document.getElementById('f-interval').value = ''; document.getElementById('f-max').value = ''; }
        filled = false;
      });
    });

    document.getElementById('back').addEventListener('click', backFromForm);
    document.getElementById('cancel').addEventListener('click', backFromForm);
    document.getElementById('save').addEventListener('click', function () {
      var name = nameVal.trim();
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

      if (!name) { fail('약 이름을 골라 주세요.', 'f-name'); return; }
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
    search: lucide('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/>'),
    plus: lucide('<path d="M12 5v14"/><path d="M5 12h14"/>'),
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
    // 약 추가·수정 중이면 다시 그리지 않는다 — 다른 앱에 다녀와도 쓰던 내용이 남게
    if (!document.hidden) { if (state.screen !== 'medForm') render(); cloudCatchUp(); ensurePushRegistered(); if (notifOn()) syncAlarms(); }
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

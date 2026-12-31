// 合言葉通信：同じ合言葉を入れた2台をつなぐ、交互に打つゲーム用の共通部品
//
//   const room = Aikotoba.enter({
//     app: 'poko4',                 // ゲームごとに変える（同じ合言葉でも別の部屋になる）
//     word: '合言葉',
//     options: { mode: 'normal' },  // 先に入った人の設定が使われる
//     check: s => true,             // 届いた状態がルールどおりかを調べる
//     onChange: () => {},           // 状態が変わるたび、または約4秒ごとに呼ばれる
//     onClose: message => {},       // 部屋に入れなかったとき
//   });
//   room.st  = { p: [先手のID, 後手のIDかnull], g: 何戦目, m: 手の一覧, o: 設定 }
//   room.seat = 0（先手） / 1（後手）
//   room.act(手) / room.rematch() / room.leave()
//
// 中継サーバーは状態を覚えないので、各スマホに保存し、相手が遅れていたら送り直す。
const Aikotoba = (() => {
    const BROKER = 'wss://broker.emqx.io:8084/mqtt';
    const LIB = 'https://cdn.jsdelivr.net/npm/mqtt@5.10.1/dist/mqtt.min.js';
    const OLD = 2 * 60 * 60 * 1000; // 2時間動きのない部屋は空き部屋とみなす
    const rnd = () => Math.random().toString(36).slice(2, 12);

    // 合言葉をそのまま流さないための変換
    function hash(s) {
        let a = 0xdeadbeef, b = 0x41c6ce57;
        for (const ch of s) { const n = ch.codePointAt(0); a = Math.imul(a ^ n, 2654435761); b = Math.imul(b ^ n, 1597334677); }
        a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
        b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
        return (a >>> 0).toString(36) + (b >>> 0).toString(36);
    }

    let me;
    try { me = localStorage.getItem('aikotoba-id'); if (!me) localStorage.setItem('aikotoba-id', me = rnd()); } catch { me = rnd(); }

    let lib;
    const loadLib = () => lib ||= new Promise((ok, ng) => {
        if (window.mqtt) return ok();
        const s = document.createElement('script');
        s.src = LIB; s.onload = ok;
        s.onerror = () => { lib = null; s.remove(); ng(); };
        document.head.append(s);
    });

    function enter({ app, word, options, check, onChange, onClose }) {
        const topic = `aikotoba-${app}-v1/` + hash(word.normalize('NFKC').trim().toLowerCase());
        let mq = null, st = null, gone = false, closed = false, seen = Date.now(), timers = [];

        const full = s => !!s.p[1];
        const valid = s => {
            try {
                return !!s && Array.isArray(s.p) && s.p.length === 2 && typeof s.p[0] === 'string'
                    && (s.p[1] === null || typeof s.p[1] === 'string') && Number.isInteger(s.g)
                    && Array.isArray(s.m) && s.m.length <= 500 && !!s.o && typeof s.o === 'object' && !!check(s);
            } catch { return false; }
        };
        const ahead = (a, b) => a.g > b.g || (a.g === b.g && (a.m.length > b.m.length || (full(a) && !full(b))));
        const save = () => { try { st && !gone ? localStorage.setItem(topic, JSON.stringify(st)) : localStorage.removeItem(topic); } catch { } };
        const load = () => { try { const s = JSON.parse(localStorage.getItem(topic)); return valid(s) && Date.now() - s.t < OLD && s.p.includes(me) ? s : null; } catch { return null; } };
        const send = () => { st.t = Date.now(); save(); mq?.publish(topic + '/state', JSON.stringify(st), { qos: 1 }); };
        const ping = bye => mq?.connected && mq.publish(topic + '/ping', JSON.stringify({ id: me, bye: !!bye, g: st?.g ?? 0, n: st?.m.length ?? 0, full: !!st && full(st) }));
        const changed = () => { if (st && !closed) onChange(); };

        function close(message) {
            closed = true;
            timers.forEach(t => { clearTimeout(t); clearInterval(t); });
            document.removeEventListener('visibilitychange', wake);
            mq?.end();
            if (message) onClose(message);
        }

        function onState(s) {
            if (!valid(s) || Date.now() - s.t > OLD) return;
            if (s.p.includes(me)) {
                if (st && !ahead(s, st)) return;
                if (full(s)) seen = Date.now();
                st = s; save();
            } else {
                const back = st && full(st) && !full(s) && st.p.includes(s.p[0]); // 対戦相手が部屋を作り直した
                if (st && full(st) && !back) return;           // 対戦中の部屋に割り込ませない
                if (full(s)) return close('この合言葉は、ほかの2人が使っています。別の合言葉にしてね。');
                if (st && !back && me < s.p[0]) return send(); // 同時に入ったときは片方だけが部屋を持つ
                st = { ...s, p: [s.p[0], me] };
                gone = false; seen = Date.now(); send(); ping();
            }
            changed();
        }

        function onPing(d) {
            if (!d || d.id === me || !st) return;
            const rival = st.p.includes(d.id);
            if (d.bye) { if (rival) { gone = true; save(); changed(); } return; }
            if (gone) return;
            if (!rival || ahead(st, { g: d.g, m: { length: d.n }, p: [0, d.full] })) send();
            if (rival) { seen = Date.now(); changed(); }
        }

        // スマホの画面を戻したとき、すぐに通信を確認する
        function wake() { if (!document.hidden && mq) { if (!mq.connected) mq.reconnect(); ping(); changed(); } }

        st = load();
        loadLib().then(() => {
            if (closed) return;
            mq = mqtt.connect(BROKER, { clientId: 'aiko_' + rnd(), keepalive: 20, reconnectPeriod: 1500, connectTimeout: 8000 });
            mq.on('connect', () => {
                mq.subscribe([topic + '/state', topic + '/ping'], { qos: 1 }, e => {
                    if (e || closed) return;
                    ping();
                    if (!st) timers.push(setTimeout(() => {    // 誰もいなければ自分が先手で部屋を作る
                        if (closed || st) return;
                        st = { p: [me, null], g: 1, m: [], o: options, t: 0 }; send(); changed();
                    }, 1500));
                });
                changed();
            });
            mq.on('close', changed);
            mq.on('message', (t, buf) => {
                if (closed) return;
                let d; try { d = JSON.parse(buf.toString()); } catch { return; }
                t.endsWith('/state') ? onState(d) : onPing(d);
            });
            document.addEventListener('visibilitychange', wake);
            timers.push(setInterval(() => { ping(); changed(); }, 4000));
            timers.push(setTimeout(() => { if (!st) close('つながりませんでした。電波を確認して、もう一度ためしてね。'); }, 15000));
            changed();
        }, () => { if (!closed) close('通信の準備ができませんでした。電波を確認して、もう一度ためしてね。'); });

        return {
            word,
            get st() { return st; },
            get seat() { return st ? st.p.indexOf(me) : -1; },
            get ready() { return !!st && full(st) && !gone; },
            get gone() { return gone; },
            get online() { return !!mq?.connected; },
            get quiet() { return !!st && full(st) && !gone && Date.now() - seen > 13000; }, // 相手からの応答がない
            act(move) { st = { ...st, m: [...st.m, move] }; send(); changed(); },
            rematch() { st = { ...st, p: [st.p[1], st.p[0]], g: st.g + 1, m: [] }; send(); changed(); },
            leave() { if (st && !gone) ping(true); st = null; save(); close(); },
        };
    }
    return { enter };
})();

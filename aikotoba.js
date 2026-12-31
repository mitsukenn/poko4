// 合言葉通信：同じ合言葉を入れた2台をつなぐ、交互に打つゲーム用の共通部品
//
//   const room = Aikotoba.enter({
//     app: 'poko4',                 // ゲームごとに変える（同じ合言葉でも別の部屋になる）
//     word: '合言葉',
//     name: '自分の名前',           // なくてもよい
//     options: { mode: 'normal' },  // 先に入った人の設定が使われる
//     check: s => true,             // 届いた状態がルールどおりかを調べる
//     onChange: () => {},           // 状態が変わるたび、または約4秒ごとに呼ばれる
//     onClose: message => {},       // 部屋に入れなかったとき
//   });
//   room.st  = { p: [先手のID, 後手のIDかnull], g: 何戦目, m: 手の一覧, o: 設定 }
//   room.seat = 0（先手） / 1（後手）
//   room.rival = 相手の名前（まだ分からない・付けていないときは空）
//   room.act(手) / room.rematch() / room.leave()
//
//   Aikotoba.showInvite(要素, 合言葉, ゲーム名)  // 招待リンクを送るボタンとQRコードを出す
//   Aikotoba.invited()                           // 招待リンクで開かれたときの合言葉（なければ空）
//
// 中継サーバーは2つ同時に使い、片方が止まっていても遊べるようにしている。
// 中継サーバーは状態を覚えないので、各スマホに保存し、相手が遅れていたら送り直す。
const Aikotoba = (() => {
    // 無料の公開MQTT。両方のスマホが、少なくとも1つは同じサーバーにつながる必要がある
    const brokers = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
    const LIB = 'https://cdn.jsdelivr.net/npm/mqtt@5.10.1/dist/mqtt.min.js';
    const QR = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js';
    const OLD = 2 * 60 * 60 * 1000; // 2時間動きのない部屋は空き部屋とみなす
    const rnd = () => Math.random().toString(36).slice(2, 12);

    // 全角・半角、大文字・小文字、ひらがな・カタカナ、空白、のばし棒の種類の違いを同じ合言葉とみなす
    const plain = s => s.normalize('NFKC').toLowerCase().replace(/[\s\p{C}]+/gu, '')
        .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60)).replace(/[-‐‑‒–—―−─~〜]/g, 'ー');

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

    // 名前は8文字まで。同じサイトのゲームどうしで共有する
    const cleanName = s => typeof s === 'string' ? [...s.normalize('NFC').replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 8).join('') : '';
    const savedName = () => { try { return cleanName(localStorage.getItem('aikotoba-name')); } catch { return ''; } };
    const saveName = s => { try { localStorage.setItem('aikotoba-name', cleanName(s)); } catch { } };

    const libs = {};
    const loadLib = src => libs[src] ||= new Promise((ok, ng) => {
        const s = document.createElement('script');
        s.src = src; s.onload = ok;
        s.onerror = () => { delete libs[src]; s.remove(); ng(new Error('load')); };
        document.head.append(s);
    });

    // ---- 招待リンク ----
    // 合言葉は # の後ろに置く（ページのサーバーには送られない）
    const link = word => location.href.split('#')[0] + '#w=' + encodeURIComponent(word);
    const setLink = word => { try { history.replaceState(null, '', word ? link(word) : location.href.split('#')[0]); } catch { } };
    const invited = () => { try { return decodeURIComponent((location.hash.match(/^#w=(.+)/) || [])[1] || '').trim().slice(0, 30); } catch { return ''; } };

    function showInvite(el, word, title) {
        if (el.dataset.word === word) return;
        el.dataset.word = word;
        const url = link(word), btn = document.createElement('button'), qr = document.createElement('div'), note = document.createElement('p');
        btn.type = 'button'; btn.textContent = '招待リンクを送る';
        qr.className = 'qr'; qr.hidden = true;
        note.textContent = '相手がリンクを開くと、合言葉が入った状態で始められます。';
        btn.onclick = async () => {
            if (navigator.share) {
                try { return await navigator.share({ title, text: `${title}で対戦しよう！`, url }); }
                catch (e) { if (e.name === 'AbortError') return; }
            }
            try { await navigator.clipboard.writeText(url); note.textContent = 'リンクをコピーしました。LINEなどに貼って送ってください。'; }
            catch { prompt('このリンクをコピーして送ってください', url); }
        };
        el.replaceChildren(btn, qr, note);
        loadLib(QR).then(() => {
            if (el.dataset.word !== word) return;
            const q = qrcode(0, 'L'); q.addData(url); q.make();
            qr.innerHTML = q.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
            qr.setAttribute('role', 'img'); qr.setAttribute('aria-label', '招待リンクのQRコード');
            qr.hidden = false;
            note.textContent = 'リンクを送るか、相手のカメラでQRコードを読み取ってもらってください。';
        }).catch(() => { }); // QRコードが出せなくても、リンクは送れる
    }

    function enter({ app, word, name, options, check, onChange, onClose }) {
        const topic = `aikotoba-${app}-v1/` + hash(plain(word) || word);
        let mqs = [], got = new Set(), hosting = false, lock = null, st = null, gone = false, closed = false, seen = Date.now(), timers = [];
        let rival = null; // 相手の名前。null はまだ届いていない
        name = cleanName(name);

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
        // つながっているサーバーすべてに流す。k は、2つのサーバーから届く同じ知らせを1回だけ扱うための番号
        const publish = (kind, d) => { const s = JSON.stringify({ ...d, k: rnd() }); mqs.forEach(q => q.connected && q.publish(`${topic}/${kind}`, s, { qos: 1 })); };
        const send = () => { st.t = Date.now(); save(); publish('state', st); };
        const ping = bye => publish('ping', { id: me, bye: !!bye, name, ask: rival === null, g: st?.g ?? 0, n: st?.m.length ?? 0, full: !!st && full(st) });
        const changed = () => { if (st && !closed) onChange(); };

        function close(message) {
            closed = true;
            timers.forEach(t => { clearTimeout(t); clearInterval(t); });
            document.removeEventListener('visibilitychange', wake);
            mqs.forEach(q => q.end());
            lock?.release().catch(() => { }); lock = null;
            if (message) onClose(message);
        }

        function onState(s) {
            if (!valid(s) || Date.now() - s.t > OLD) return;
            if (s.p.includes(me)) {
                if (st && !ahead(s, st)) return;
                const joined = full(s) && !(st && full(st));
                if (full(s)) seen = Date.now();
                st = s; save();
                if (joined) ping();
            } else {
                const back = st && full(st) && !full(s) && st.p.includes(s.p[0]); // 対戦相手が部屋を作り直した
                if (st && full(st) && !back) return;           // 対戦中の部屋に割り込ませない
                if (full(s)) return close('この合言葉は、ほかの2人が使っています。別の合言葉にしてね。');
                if (st && !back && me < s.p[0]) return send(); // 同時に入ったときは片方だけが部屋を持つ
                st = { ...s, p: [s.p[0], me] };
                gone = false; rival = null; seen = Date.now(); send(); ping();
            }
            changed();
        }

        function onPing(d) {
            if (!d || d.id === me || !st) return;
            const known = st.p.includes(d.id);
            if (d.bye) { if (known) { gone = true; save(); changed(); } return; }
            if (gone) return;
            if (!known || ahead(st, { g: d.g, m: { length: d.n }, p: [0, d.full] })) send();
            if (known) {
                rival = cleanName(d.name); seen = Date.now();
                if (d.ask) ping();   // 相手がこちらの名前をまだ知らない
                changed();
            }
        }

        // 待っている間と対戦中は、スマホの画面が自動で消えないようにする（対応していない機種では何もしない）
        async function keepAwake() {
            if (!navigator.wakeLock || document.hidden || closed || (lock && !lock.released)) return;
            try { const l = await navigator.wakeLock.request('screen'); if (closed || (lock && !lock.released)) l.release(); else lock = l; } catch { }
        }

        // スマホの画面を戻したとき、すぐに通信を確認する
        function wake() { if (!document.hidden && mqs.length) { mqs.forEach(q => q.connected || q.reconnect()); ping(); keepAwake(); changed(); } }

        function connect(url) {
            const q = mqtt.connect(url, { clientId: 'aiko_' + rnd(), keepalive: 20, reconnectPeriod: 2000, connectTimeout: 8000 });
            q.on('connect', () => {
                q.subscribe([topic + '/state', topic + '/ping'], { qos: 1 }, e => {
                    if (e || closed) return;
                    ping();
                    if (st || hosting) return;
                    hosting = true;
                    timers.push(setTimeout(() => {    // 誰もいなければ自分が先手で部屋を作る
                        if (closed || st) return;
                        st = { p: [me, null], g: 1, m: [], o: options, t: 0 }; send(); changed();
                    }, 1500));
                });
                changed();
            });
            q.on('error', () => { }); // つなぎ直しは mqtt.js が続ける
            q.on('close', changed);
            q.on('message', (t, buf) => {
                if (closed) return;
                let d; try { d = JSON.parse(buf.toString()); } catch { return; }
                if (d?.k) {
                    if (got.has(d.k)) return;
                    got.add(d.k);
                    if (got.size > 300) got.delete(got.values().next().value);
                    delete d.k;
                }
                t.endsWith('/state') ? onState(d) : onPing(d);
            });
            return q;
        }

        st = load();
        setLink(word);
        keepAwake();
        loadLib(LIB).then(() => {
            if (closed) return;
            mqs = brokers.map(connect);
            document.addEventListener('visibilitychange', wake);
            timers.push(setInterval(() => { ping(); changed(); }, 4000));
            timers.push(setTimeout(() => { if (!st) close('つながりませんでした。電波を確認して、もう一度ためしてね。'); }, 15000));
            changed();
        }, () => { if (!closed) close('通信の準備ができませんでした。電波を確認して、もう一度ためしてね。'); });

        return {
            word, name,
            get rival() { return rival || ''; },
            get st() { return st; },
            get seat() { return st ? st.p.indexOf(me) : -1; },
            get ready() { return !!st && full(st) && !gone; },
            get gone() { return gone; },
            get online() { return mqs.some(q => q.connected); },
            get quiet() { return !!st && full(st) && !gone && Date.now() - seen > 13000; }, // 相手からの応答がない
            act(move) { st = { ...st, m: [...st.m, move] }; send(); changed(); },
            rematch() { st = { ...st, p: [st.p[1], st.p[0]], g: st.g + 1, m: [] }; send(); changed(); },
            leave() { if (st && !gone) ping(true); st = null; save(); setLink(''); close(); },
        };
    }
    return { enter, savedName, saveName, invited, showInvite, brokers, plain };
})();

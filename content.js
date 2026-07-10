// 状態管理変数
let ENGINE = localStorage.getItem('aozora_engine') || 'voicevox';
let SPEAKER_ID = parseInt(localStorage.getItem('aozora_speaker_id') || '3', 10);
let COEIROINK_SPEAKER_UUID = localStorage.getItem('aozora_coeiroink_speaker_uuid') || '3c37fa81-1fb7-4ad2-8b8b-172fd2f1adbd';
let COEIROINK_STYLE_ID = parseInt(localStorage.getItem('aozora_coeiroink_style_id') || '0', 10);
let SPEED_SCALE = parseFloat(localStorage.getItem('aozora_speed_scale') || '1.1', 10);
let VOICEVOX_ADDR = localStorage.getItem('aozora_voicevox_addr') || 'http://localhost:50021';
let COEIROINK_ADDR = localStorage.getItem('aozora_coeiroink_addr') || 'http://localhost:50032';
const GAP_TIME = 100; // 文の継ぎ目のラグを最小限に抑える (100ms)
let sentences = [];
let currentIndex = 0;
let isPlaying = false;
let isSpeaking = false;
let isJumping = false;
const audioCache = new Map(); // index -> Promise<base64>
let currentSite = null; // 検出したサイト設定
let initializedUrl = null; // 初期化済みURL（SPA遷移検知用）

// 対応サイトごとの本文・タイトル・著者セレクタ
const SITE_CONFIGS = {
  aozora: {
    id: 'aozora',
    name: '青空文庫',
    hostPattern: /(^|\.)aozora\.gr\.jp$/i,
    mainTextSelectors: ['.main_text'],
    titleSelectors: ['h1.title'],
    authorSelectors: ['h2.author']
  },
  kakuyomu: {
    id: 'kakuyomu',
    name: 'カクヨム',
    hostPattern: /(^|\.)kakuyomu\.jp$/i,
    // エピソード本文のみ（作品トップは対象外）
    pathPattern: /\/works\/[^/]+\/episodes\//,
    mainTextSelectors: ['.widget-episodeBody', '.js-episode-body'],
    titleSelectors: ['.widget-episodeTitle', '#contentMain-header-workTitle'],
    authorSelectors: ['#contentMain-header-author a', '#contentMain-header-author']
  },
  narou: {
    id: 'narou',
    name: '小説家になろう',
    hostPattern: /(^|\.)syosetu\.com$/i,
    // 新UI: .p-novel__body / 旧UI: #novel_honbun
    mainTextSelectors: ['.p-novel__body', '#novel_honbun', '#novel_color'],
    titleSelectors: ['h1.p-novel__title', '.novel_subtitle', '.p-novel__title'],
    authorSelectors: ['.p-novel__author a', '.novel_writername a', '.p-novel__author', '.novel_writername']
  }
};

function detectSite() {
  const host = location.hostname;
  const path = location.pathname;
  for (const key of Object.keys(SITE_CONFIGS)) {
    const cfg = SITE_CONFIGS[key];
    if (!cfg.hostPattern.test(host)) continue;
    if (cfg.pathPattern && !cfg.pathPattern.test(path)) continue;
    return cfg;
  }
  return null;
}

function queryFirst(selectors, root = document) {
  for (const sel of selectors) {
    const el = root.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function getBookmarkKey() {
  // ホスト込みでサイト横断の衝突を避ける
  return 'aozora_bookmark_' + location.hostname + location.pathname;
}

// 動的CSSスタイルの挿入 (スパンによる行間・改行崩れを完全に防止する)
(function injectStyles() {
  const style = document.createElement('style');
  style.id = 'aozora-reader-styles';
  style.textContent = `
    .aozora_reader {
      display: inline !important;
      line-height: inherit !important; /* 親要素の美しい行間を完全に維持 */
      vertical-align: baseline !important;
      transition: background-color 0.2s ease;
      border-radius: 3px;
      cursor: pointer;
      -webkit-box-decoration-break: clone;
      box-decoration-break: clone; /* 複数行にわたる背景塗りの崩れ防止 */
    }
    
    /* 再生中のハイライト */
    .aozora_reader.aozora-highlight {
      background-color: rgba(255, 235, 59, 0.45) !important;
    }
    
    /* しおり位置の表示 (ボーダー重なり・ズレ防止のため、薄いグリーン背景に変更) */
    .aozora_reader.aozora-bookmark {
      background-color: rgba(76, 175, 80, 0.2) !important;
    }
    
    /* 本物のブロックディバイダー要素による改行処理 (装飾なし・純粋な改行として機能) */
    .aozora-divider {
      display: block !important;
      clear: both !important;
      height: 0 !important;
      margin: 0 !important;
      padding: 0 !important;
      border: none !important;
    }
  `;
  document.head.appendChild(style);
})();

function log(msg, type = 'info') {
  const time = new Date().toLocaleTimeString();
  console.log(`[AozoraReader][${time}][${type}] ${msg}`);
}

// 1. 各コンテナ直下のBRタグおよび句点（。！？）で区切り、<span class="aozora_reader">で包む処理 (ruby内のBRや句点は無視)
function wrapDirectChildrenWithSpan(container) {
  // すでにスパン自体である場合は処理をスキップ (ネスト防止)
  if (container.classList && container.classList.contains('aozora_reader')) return;
  // すでにコンテナ直下に aozora_reader がある場合はスキップ (無限ループ防止)
  if (container.querySelector && container.querySelector(':scope > .aozora_reader')) return;

  const childNodes = Array.from(container.childNodes);
  if (childNodes.length === 0) return;

  // コンテナの中身を一度クリアし、再構成する
  container.innerHTML = '';

  let currentSpan = document.createElement('span');
  currentSpan.className = 'aozora_reader';

  childNodes.forEach(node => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent;
      // 句点・感嘆符・疑問符で分割する正規表現 (区切り文字自体も含む、改行コード\nは無視)
      const regex = /([^。！？]*[。！？]+|[^。！？]+)/g;
      let match;
      let hasMatch = false;

      while ((match = regex.exec(text)) !== null) {
        hasMatch = true;
        const part = match[0];
        const textNode = document.createTextNode(part);
        currentSpan.appendChild(textNode);

        // 分割パーツの末尾が句点などの文末記号である場合、ここでスパンを区切る
        if (/[。！？]$/.test(part)) {
          if (currentSpan.childNodes.length > 0) {
            container.appendChild(currentSpan);
          }
          currentSpan = document.createElement('span');
          currentSpan.className = 'aozora_reader';
        }
      }
      
      if (!hasMatch && text.length > 0) {
        currentSpan.appendChild(document.createTextNode(text));
      }
    } 
    else if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.tagName === 'BR') {
        // BRタグの場合は、これまでのスパンを確定してマウント
        if (currentSpan.childNodes.length > 0) {
          container.appendChild(currentSpan);
        }
        // 本物のブロックディバイダー要素を作成して挿入 (BR自体は差し替え)
        const divider = document.createElement('div');
        divider.className = 'aozora-divider';
        container.appendChild(divider);

        currentSpan = document.createElement('span');
        currentSpan.className = 'aozora_reader';
      }
      else if (
        ['DIV', 'P', 'BLOCKQUOTE'].includes(node.tagName) || 
        (node.tagName !== 'RUBY' && node.querySelector && node.querySelector('br'))
      ) {
        // ブロック要素、または内部にBRタグを含んでいるインライン要素(span等)が出現した場合
        // まず現在処理中のインラインスパンを確定マウント
        if (currentSpan.childNodes.length > 0) {
          container.appendChild(currentSpan);
        }
        
        // その要素自体の「中身」に対して再帰的に同じ処理を適用 (インライン要素内部のBRをフラット化するため)
        const clonedBlock = node.cloneNode(true);
        wrapDirectChildrenWithSpan(clonedBlock);
        container.appendChild(clonedBlock); // 処理済みブロック/要素をマウント
        
        // 次のテキスト用のスパンを新しく開始
        currentSpan = document.createElement('span');
        currentSpan.className = 'aozora_reader';
      }
      else {
        // rubyやstrongなどのインライン要素は、現在のスパンに追加
        currentSpan.appendChild(node.cloneNode(true));
        
        // インライン要素の内部テキストに句点等の文末記号が含まれている場合は、そこで区切る
        const cleanText = node.innerText || '';
        if (/[。！？]/.test(cleanText)) {
          if (currentSpan.childNodes.length > 0) {
            container.appendChild(currentSpan);
          }
          currentSpan = document.createElement('span');
          currentSpan.className = 'aozora_reader';
        }
      }
    }
  });

  // 最後に残ったバッファがあれば確定マウント
  if (currentSpan.childNodes.length > 0) {
    container.appendChild(currentSpan);
  }
}

// 既存の aozora_reader スパンおよび divider をすべてアンラップして元のクリーンなDOM状態に戻す関数 (多重処理・ネスト防止)
function unwrapAozoraSpans() {
  // まず、追加した div.aozora-divider を元の br タグに復元する
  const dividers = document.querySelectorAll('.aozora-divider');
  dividers.forEach(div => {
    const parent = div.parentNode;
    if (parent) {
      const br = document.createElement('br');
      parent.replaceChild(br, div);
    }
  });

  const spans = document.querySelectorAll('.aozora_reader');
  spans.forEach(span => {
    const parent = span.parentNode;
    if (parent) {
      // span の中身（子ノード群）をすべて span の直前に挿入
      while (span.firstChild) {
        parent.insertBefore(span.firstChild, span);
      }
      span.remove(); // 空になった span 自体を削除
    }
  });
}

// タイトル/著者要素を1文としてラップする
function wrapMetaElement(el) {
  if (!el || el.querySelector('.aozora_reader')) return;
  // すでに自身が aozora_reader の場合はスキップ
  if (el.classList && el.classList.contains('aozora_reader')) return;
  // 中身が実質空ならスキップ
  if (!(el.innerText || '').trim()) return;
  const wrapper = document.createElement('span');
  wrapper.className = 'aozora_reader';
  while (el.firstChild) {
    wrapper.appendChild(el.firstChild);
  }
  el.appendChild(wrapper);
}

// 複数セレクタから重複なく要素を集めてラップ
function wrapMetaBySelectors(selectors) {
  const seen = new Set();
  for (const sel of selectors) {
    document.querySelectorAll(sel).forEach(el => {
      if (seen.has(el)) return;
      // すでに別セレクタで祖先/子孫がラップ対象なら、内側だけ処理されるのでここではそのまま
      seen.add(el);
      wrapMetaElement(el);
    });
  }
}

// 2. 本文全体の初期化処理
function initializeSentences() {
  if (!currentSite) {
    log('対応サイトではありません。', 'error');
    return false;
  }

  const mainText = queryFirst(currentSite.mainTextSelectors);
  if (!mainText) {
    log(`[${currentSite.name}] メインテキスト領域が見つかりませんでした。`, 'error');
    return false;
  }

  // 以前の実行によるスパンがあれば一旦すべて解除してクリーンな元の状態に戻す
  unwrapAozoraSpans();

  // タイトルと著者名が存在すれば、それらも朗読対象としてスパンでラッピングする
  wrapMetaBySelectors(currentSite.titleSelectors);
  wrapMetaBySelectors(currentSite.authorSelectors);

  log(`[${currentSite.name}] 本文の再構成（句点・BR区切り）を開始します...`);

  // 本文コンテナ内を句点・BR基準で再構成
  // なろうの前書き/本文/後書きやカクヨムの <p> 段落も、ブロック再帰でまとめて処理される
  wrapDirectChildrenWithSpan(mainText);

  // 再構成された aozora_reader を配列として収集しインデックスを付与
  // タイトル/著者も本文外にあるため document 全体から収集
  sentences = Array.from(document.querySelectorAll('.aozora_reader'));

  // 空白だけの要素などは除外する
  sentences = sentences.filter(span => {
    const text = getCleanText(span);
    return text.length > 0;
  });

  if (sentences.length === 0) {
    log(`[${currentSite.name}] 読み上げ可能な文が見つかりませんでした。`, 'error');
    return false;
  }

  sentences.forEach((span, index) => {
    span.setAttribute('data-sentence-index', index);
    span.title = 'ここから朗読する';

    span.onclick = (e) => {
      e.stopPropagation();
      jumpToSentence(index);
    };
  });

  // しおり（前回読んだ位置）の復元
  currentIndex = 0;
  const savedIndex = localStorage.getItem(getBookmarkKey());
  if (savedIndex !== null) {
    const parsedIndex = parseInt(savedIndex, 10);
    if (parsedIndex >= 0 && parsedIndex < sentences.length) {
      currentIndex = parsedIndex;
      log(`しおりから再生位置を復元しました: インデックス ${currentIndex}`);

      // 復元箇所にブックマーク用クラスを付与し、自動スクロール
      setTimeout(() => {
        const targetSpan = sentences[currentIndex];
        if (targetSpan) {
          targetSpan.classList.add('aozora-bookmark');
          if (!isElementInViewport(targetSpan)) {
            targetSpan.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        }
      }, 300);
    }
  }

  log(`文分割完了: 全${sentences.length}行（選択範囲）を登録しました。`);
  return true;
}

// 3. ルビや注記のクレンジング処理 (漢字の代わりにふりがな rt を優先して読み上げる)
function getCleanText(span) {
  const clone = span.cloneNode(true);
  
  // rubyタグをすべて抽出し、そのふりがな(rt)テキストのみに置き換える
  clone.querySelectorAll('ruby').forEach(ruby => {
    const rtElements = ruby.querySelectorAll('rt');
    if (rtElements.length > 0) {
      // 複数のrtタグがある場合（文字ごとのルビなど）もすべて結合
      const furigana = Array.from(rtElements)
        .map(rt => rt.innerText.trim())
        .join('');
      
      // rubyタグ要素そのものを、ふりがなのテキストノードに差し替える
      const textNode = document.createTextNode(furigana);
      ruby.parentNode.replaceChild(textNode, ruby);
    }
  });

  return clone.innerText.trim()
    .replace(/\s+/g, '') // 空白スペースの削除
    .replace(/［＃[^］]+］/g, ''); // 青空文庫特有の注記文字（［＃「…」は縦中横］など）を削除
}

// 4. 音声合成サーバーへの非同期リクエスト
function requestVoicevoxBase64(text) {
  return new Promise((resolve) => {
    if (!chrome.runtime || !chrome.runtime.id) {
      log('コンテキストが無効になりました。', 'error');
      resolve(null);
      return;
    }
    
    try {
      chrome.runtime.sendMessage({
        action: 'synthesize',
        engine: ENGINE,
        text: text,
        speakerId: SPEAKER_ID,
        speedScale: SPEED_SCALE,
        coeiroinkSpeakerUuid: COEIROINK_SPEAKER_UUID,
        coeiroinkStyleId: COEIROINK_STYLE_ID,
        voicevoxAddr: VOICEVOX_ADDR,
        coeiroinkAddr: COEIROINK_ADDR
      }, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        if (!response || !response.success) {
          log(`音声合成失敗詳細: ${response ? response.error : '無効な応答'}`, 'error');
          resolve(null);
          return;
        }
        resolve(response.base64Wav);
      });
    } catch (e) {
      resolve(null);
    }
  });
}

// 5. 2つ先読み（プリフェッチ）キャッシュ制御
function updatePrefetch() {
  if (!isPlaying) return;
  const prefetchLimit = 2;

  // 範囲外のキャッシュの削除
  for (const idx of audioCache.keys()) {
    if (idx < currentIndex || idx > currentIndex + prefetchLimit) {
      audioCache.delete(idx);
    }
  }

  // 2つ先まで先読みリクエストを並行して飛ばす
  for (let i = 0; i <= prefetchLimit; i++) {
    const targetIdx = currentIndex + i;
    if (targetIdx >= sentences.length) break;

    if (!audioCache.has(targetIdx)) {
      const text = getCleanText(sentences[targetIdx]);
      if (text.length > 0) {
        audioCache.set(targetIdx, requestVoicevoxBase64(text));
      }
    }
  }
}

// 6. 再生ループ処理
async function playLoop() {
  if (!isPlaying || isSpeaking) return;

  if (currentIndex >= sentences.length) {
    log('全本文の朗読が終了しました。');
    stopPlayback();
    return;
  }

  isSpeaking = true;
  isJumping = false; // ループ開始時にリセット

  // 読んでいる一文をハイライト & スクロール
  highlightSentence(currentIndex);

  // キャッシュ先読みの更新
  updatePrefetch();

  // キャッシュからPromiseを取得
  let promise = audioCache.get(currentIndex);
  if (!promise) {
    const text = getCleanText(sentences[currentIndex]);
    promise = requestVoicevoxBase64(text);
    audioCache.set(currentIndex, promise);
  }

  const base64Wav = await promise;

  // 音声の取得に失敗した場合は、ループの突き抜け防止のため再生を安全に停止する
  if (!base64Wav) {
    log('音声の取得に失敗しました。エンジンが起動しているか確認してください。', 'error');
    stopPlayback();
    return;
  }

  // 音声合成取得中にジャンプされた場合は再生をスキップ
  if (isPlaying && !isJumping) {
    try {
      const response = await new Promise((resolve) => {
        if (!chrome.runtime || !chrome.runtime.id) {
          resolve({ success: false, error: 'Context invalidated' });
          return;
        }
        chrome.runtime.sendMessage({
          action: 'play_offscreen',
          base64Wav: base64Wav,
          gapTime: GAP_TIME
        }, resolve);
      });

      if (!response || !response.success) {
        log(`再生失敗: ${response ? response.error : '応答なし'}`, 'error');
      }
    } catch (e) {
      log(`再生例外: ${e.message}`, 'error');
    }
  }

  isSpeaking = false;

  if (isPlaying) {
    if (isJumping) {
      // ジャンプされた場合はインデックスを加算せず、フラグを倒して次のループへ
      isJumping = false;
    } else {
      currentIndex++;
    }
    playLoop();
  }
}

// 要素が現在のビューポート（見えている範囲）の中にあるか判定する関数 (上下に40pxのマージンを設定)
function isElementInViewport(el) {
  const rect = el.getBoundingClientRect();
  const buffer = 40;
  return (
    rect.top >= buffer &&
    rect.bottom <= (window.innerHeight || document.documentElement.clientHeight) - buffer
  );
}

// 7. 現在再生中のハイライトとスクロール
function highlightSentence(index) {
  // ページ上のすべてのハイライト・しおり表示をクラス名検索で根こそぎクリア (消し残し・残像防止)
  document.querySelectorAll('.aozora-highlight, .aozora-bookmark').forEach(span => {
    span.classList.remove('aozora-highlight', 'aozora-bookmark');
  });

  const currentSpan = sentences[index];
  if (currentSpan) {
    // 読み上げ箇所をハイライト
    currentSpan.classList.add('aozora-highlight');

    // しおり位置の永続化
    localStorage.setItem(getBookmarkKey(), index);

    // 画面外に隠れている場合のみ、中央にスムーズスクロールさせる
    if (!isElementInViewport(currentSpan)) {
      currentSpan.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }
}

// 8. 再生制御処理
function startPlayback() {
  if (isPlaying) return;
  isPlaying = true;
  
  const playBtn = document.getElementById('aozora-play-btn');
  if (playBtn) {
    playBtn.innerHTML = '⏸ 一時停止';
    playBtn.style.backgroundColor = '#d32f2f';
  }
  
  playLoop();
}

function stopPlayback() {
  isPlaying = false;
  isSpeaking = false;
  
  const playBtn = document.getElementById('aozora-play-btn');
  if (playBtn) {
    playBtn.innerHTML = '▶ 朗読開始';
    playBtn.style.backgroundColor = '#388e3c';
  }

  // キャッシュクリア
  audioCache.clear();

  // 音声の即時停止命令
  if (chrome.runtime && chrome.runtime.id) {
    try {
      chrome.runtime.sendMessage({ action: 'stop_offscreen' });
    } catch (e) {
      // 握りつぶし
    }
  }

  // ハイライト消去
  document.querySelectorAll('.aozora-highlight, .aozora-bookmark').forEach(span => {
    span.classList.remove('aozora-highlight', 'aozora-bookmark');
  });
}

// 指定位置へジャンプして朗読を開始・再開する関数 (競合・多重ループ対策)
function jumpToSentence(index) {
  log(`ジャンプ要求: インデックス ${index}`);
  
  // ジャンプ用のフラグ設定とインデックス更新
  isJumping = true;
  currentIndex = index;

  // キャッシュのクリア (ジャンプ先から作り直すため)
  audioCache.clear();

  // 現在再生中のものがあれば停止要求 (これによって現在の playLoop の await 待ちが解除される)
  if (chrome.runtime && chrome.runtime.id) {
    try {
      chrome.runtime.sendMessage({ action: 'stop_offscreen' });
    } catch (e) {
      // 握りつぶし
    }
  }

  // 再生停止中であれば、新しく再生ループを起動する
  if (!isPlaying) {
    startPlayback();
  }
}

// 9. UIパネルの作成とマウント
function createControlPanel() {
  const panel = document.createElement('div');
  panel.id = 'aozora-reader-panel';
  panel.style.cssText = `
    position: fixed;
    top: 20px;
    right: 20px;
    width: 230px;
    background: rgba(25, 25, 25, 0.95);
    color: #e0e0e0;
    font-family: sans-serif;
    font-size: 11px;
    padding: 12px;
    border-radius: 8px;
    box-shadow: 0 4px 20px rgba(0,0,0,0.6);
    z-index: 999999;
    border: 1px solid #444;
    text-align: left;
    user-select: none;
  `;

  panel.innerHTML = `
    <div style="font-weight:bold; border-bottom:1px solid #444; padding-bottom:6px; margin-bottom:10px; font-size:12px; color:#fff; display:flex; justify-content:space-between; align-items:center;">
      <span id="aozora-panel-title">📖 ${(currentSite && currentSite.name) || '小説'} 朗読</span>
      <span id="aozora-close-btn" style="cursor:pointer; color:#aaa; font-weight:normal;">[閉じる]</span>
    </div>
    
    <div id="aozora-panel-body">
      <!-- 朗読制御ボタン -->
      <button id="aozora-play-btn" style="width:100%; height:32px; background:#388e3c; color:#fff; border:none; border-radius:4px; font-weight:bold; font-size:11px; cursor:pointer; margin-bottom:8px; transition: background 0.2s;">▶ 朗読開始</button>
      
      <!-- 最初から巻き戻し -->
      <button id="aozora-reset-btn" style="width:100%; height:26px; background:#444; color:#ccc; border:1px solid #555; border-radius:4px; font-size:10px; cursor:pointer; margin-bottom:10px; transition: background 0.2s;">↩️ 最初から読む</button>
      
      <!-- 音声エンジン選択 -->
      <div style="margin-bottom:10px;">
        <div style="margin-bottom:2px;">音声エンジン:</div>
        <select id="aozora-engine-select" style="width:100%; height:24px; background:#333; color:#fff; border:1px solid #555; border-radius:4px; padding:2px; font-size:10px; cursor:pointer;">
          <option value="voicevox">VOICEVOX (50021)</option>
          <option value="coeiroink">COEIROINK (50032)</option>
        </select>
      </div>

      <!-- カスタムアドレス設定 -->
      <div style="margin-bottom:10px;">
        <div style="margin-bottom:2px;">VOICEVOX アドレス:</div>
        <input type="text" id="aozora-vv-addr" value="${VOICEVOX_ADDR}" style="width:100%; height:20px; background:#333; color:#fff; border:1px solid #555; border-radius:4px; padding:2px; font-size:10px; box-sizing:border-box;">
      </div>
      <div style="margin-bottom:10px;">
        <div style="margin-bottom:2px;">COEIROINK アドレス:</div>
        <input type="text" id="aozora-coeiroink-addr" value="${COEIROINK_ADDR}" style="width:100%; height:20px; background:#333; color:#fff; border:1px solid #555; border-radius:4px; padding:2px; font-size:10px; box-sizing:border-box;">
      </div>

      <!-- 再生速度設定 -->
      <div style="margin-bottom:10px;">
        <div style="display:flex; justify-content:space-between; margin-bottom:2px;">
          <span>朗読速度:</span>
          <div><span id="aozora-speed-val" style="color:#70ff70; font-weight:bold;">${SPEED_SCALE}</span>倍</div>
        </div>
        <input type="range" id="aozora-speed-range" min="0.5" max="2.0" step="0.1" value="${SPEED_SCALE}" style="width:100%; cursor:pointer; margin:0;">
      </div>
      
      <!-- 話者スタイル選択 -->
      <div>
        <div style="margin-bottom:2px;">話者選択:</div>
        <select id="aozora-speaker-select" style="width:100%; height:24px; background:#333; color:#fff; border:1px solid #555; border-radius:4px; padding:2px; font-size:10px; cursor:pointer;">
          <!-- 動的に切り替え -->
        </select>
      </div>
    </div>
  `;

  document.body.appendChild(panel);

  const voicevoxOptions = `
    <optgroup label="ずんだもん">
      <option value="3">ずんだもん（ノーマル）</option>
      <option value="1">ずんだもん（あまあま）</option>
      <option value="5">ずんだもん（セクシー）</option>
      <option value="7">ずんだもん（ツンツン）</option>
      <option value="22">ずんだもん（ささやき）</option>
      <option value="38">ずんだもん（ヒソヒソ）</option>
    </optgroup>
    <optgroup label="四国めたん">
      <option value="2">四国めたん（ノーマル）</option>
      <option value="0">四国めたん（あまあま）</option>
      <option value="4">四国めたん（セクシー）</option>
      <option value="6">四国めたん（ツンツン）</option>
    </optgroup>
    <optgroup label="春日部つむぎ">
      <option value="8">春日部つむぎ（ノーマル）</option>
    </optgroup>
    <optgroup label="雨晴はう">
      <option value="10">雨晴はう（ノーマル）</option>
    </optgroup>
    <optgroup label="波音リツ">
      <option value="9">波音リツ（ノーマル）</option>
    </optgroup>
    <optgroup label="冥鳴ひまり">
      <option value="14">冥鳴ひまり（ノーマル）</option>
    </optgroup>
    <optgroup label="玄野武宏">
      <option value="11">玄野武宏（ノーマル）</option>
    </optgroup>
    <optgroup label="青山龍星">
      <option value="13">青山龍星（ノーマル）</option>
    </optgroup>
  `;

  const coeiroinkOptions = `
    <optgroup label="つくよみちゃん">
      <option value="3c37fa81-1fb7-4ad2-8b8b-172fd2f1adbd:0">つくよみちゃん（ノーマル）</option>
      <option value="3c37fa81-1fb7-4ad2-8b8b-172fd2f1adbd:1">つくよみちゃん（あまあま）</option>
      <option value="3c37fa81-1fb7-4ad2-8b8b-172fd2f1adbd:2">つくよみちゃん（セクシー）</option>
      <option value="3c37fa81-1fb7-4ad2-8b8b-172fd2f1adbd:3">つくよみちゃん（ツンツン）</option>
      <option value="3c37fa81-1fb7-4ad2-8b8b-172fd2f1adbd:4">つくよみちゃん（ささやき）</option>
    </optgroup>
    <optgroup label="シロワニさん">
      <option value="dcfda1be-ca7e-40dc-bc0e-0d192131b7b6:0">シロワニさん（ノーマル）</option>
      <option value="dcfda1be-ca7e-40dc-bc0e-0d192131b7b6:1">シロワニさん（喜び）</option>
      <option value="dcfda1be-ca7e-40dc-bc0e-0d192131b7b6:5">シロワニさん（ささやき）</option>
    </optgroup>
  `;

  const engineSelect = document.getElementById('aozora-engine-select');
  const speakerSelect = document.getElementById('aozora-speaker-select');

  const updateSpeakerSelect = async () => {
    speakerSelect.innerHTML = '<option value="">読み込み中...</option>';
    
    try {
      const response = await new Promise((resolve) => {
        if (!chrome.runtime || !chrome.runtime.id) {
          resolve({ success: false, error: 'Context invalidated' });
          return;
        }
        chrome.runtime.sendMessage({
          action: 'get_speakers',
          engine: ENGINE,
          voicevoxAddr: VOICEVOX_ADDR,
          coeiroinkAddr: COEIROINK_ADDR
        }, resolve);
      });

      if (!response || !response.success || !response.speakers) {
        throw new Error(response ? response.error : 'No speakers returned');
      }

      let html = '';
      if (ENGINE === 'coeiroink') {
        response.speakers.forEach(sp => {
          html += `<optgroup label="${sp.speakerName}">`;
          sp.styles.forEach(style => {
            html += `<option value="${sp.speakerUuid}:${style.styleId}">${sp.speakerName}（${style.styleName}）</option>`;
          });
          html += `</optgroup>`;
        });
        speakerSelect.innerHTML = html;
        
        speakerSelect.value = `${COEIROINK_SPEAKER_UUID}:${COEIROINK_STYLE_ID}`;
        if (!speakerSelect.value && speakerSelect.options.length > 0) {
          speakerSelect.selectedIndex = 0;
          const [uuid, style] = speakerSelect.value.split(':');
          COEIROINK_SPEAKER_UUID = uuid;
          COEIROINK_STYLE_ID = parseInt(style, 10);
          localStorage.setItem('aozora_coeiroink_speaker_uuid', COEIROINK_SPEAKER_UUID);
          localStorage.setItem('aozora_coeiroink_style_id', COEIROINK_STYLE_ID);
        }
      } else {
        response.speakers.forEach(sp => {
          html += `<optgroup label="${sp.name}">`;
          sp.styles.forEach(style => {
            html += `<option value="${style.id}">${sp.name}（${style.name}）</option>`;
          });
          html += `</optgroup>`;
        });
        speakerSelect.innerHTML = html;

        speakerSelect.value = SPEAKER_ID;
        if (!speakerSelect.value && speakerSelect.options.length > 0) {
          speakerSelect.selectedIndex = 0;
          SPEAKER_ID = parseInt(speakerSelect.value, 10);
          localStorage.setItem('aozora_speaker_id', SPEAKER_ID);
        }
      }
    } catch (err) {
      log(`話者リストの動的取得に失敗したためフォールバックを使用します: ${err.message}`, 'warning');
      if (ENGINE === 'coeiroink') {
        speakerSelect.innerHTML = coeiroinkOptions;
        speakerSelect.value = `${COEIROINK_SPEAKER_UUID}:${COEIROINK_STYLE_ID}`;
        if (!speakerSelect.value && speakerSelect.options.length > 0) {
          speakerSelect.selectedIndex = 0;
          const [uuid, style] = speakerSelect.value.split(':');
          COEIROINK_SPEAKER_UUID = uuid;
          COEIROINK_STYLE_ID = parseInt(style, 10);
        }
      } else {
        speakerSelect.innerHTML = voicevoxOptions;
        speakerSelect.value = SPEAKER_ID;
        if (!speakerSelect.value && speakerSelect.options.length > 0) {
          speakerSelect.selectedIndex = 0;
          SPEAKER_ID = parseInt(speakerSelect.value, 10);
        }
      }
    }
  };

  // UI初期化
  engineSelect.value = ENGINE;
  updateSpeakerSelect();

  // UIイベントバインド
  const playBtn = document.getElementById('aozora-play-btn');
  playBtn.onclick = () => {
    if (isPlaying) {
      stopPlayback();
    } else {
      startPlayback();
    }
  };

  const resetBtn = document.getElementById('aozora-reset-btn');
  resetBtn.onclick = () => {
    stopPlayback();
    currentIndex = 0;
    localStorage.removeItem(getBookmarkKey()); // しおりを初期化
    startPlayback();
  };

  engineSelect.onchange = (e) => {
    ENGINE = e.target.value;
    localStorage.setItem('aozora_engine', ENGINE);
    updateSpeakerSelect();
    
    if (isPlaying) {
      jumpToSentence(currentIndex);
    } else {
      audioCache.clear();
    }
  };

  const speedRange = document.getElementById('aozora-speed-range');
  const speedVal = document.getElementById('aozora-speed-val');
  
  // ドラッグ中は数値のみリアルタイム更新
  speedRange.oninput = (e) => {
    SPEED_SCALE = parseFloat(e.target.value);
    speedVal.innerText = SPEED_SCALE;
  };
  
  // ドラッグを離したタイミングでキャッシュクリア＆現在の文から新設定で再生し直す
  speedRange.onchange = (e) => {
    SPEED_SCALE = parseFloat(e.target.value);
    localStorage.setItem('aozora_speed_scale', SPEED_SCALE);
    
    if (isPlaying) {
      jumpToSentence(currentIndex);
    } else {
      audioCache.clear();
    }
  };

  speakerSelect.onchange = (e) => {
    if (ENGINE === 'coeiroink') {
      const [uuid, style] = e.target.value.split(':');
      COEIROINK_SPEAKER_UUID = uuid;
      COEIROINK_STYLE_ID = parseInt(style, 10);
      localStorage.setItem('aozora_coeiroink_speaker_uuid', COEIROINK_SPEAKER_UUID);
      localStorage.setItem('aozora_coeiroink_style_id', COEIROINK_STYLE_ID);
    } else {
      SPEAKER_ID = parseInt(e.target.value, 10);
      localStorage.setItem('aozora_speaker_id', SPEAKER_ID);
    }
    
    if (isPlaying) {
      jumpToSentence(currentIndex);
    } else {
      audioCache.clear();
    }
  };

  const vvAddrInput = document.getElementById('aozora-vv-addr');
  const coeiroinkAddrInput = document.getElementById('aozora-coeiroink-addr');

  vvAddrInput.onchange = (e) => {
    VOICEVOX_ADDR = e.target.value.trim();
    localStorage.setItem('aozora_voicevox_addr', VOICEVOX_ADDR);
    updateSpeakerSelect();
    if (isPlaying) {
      jumpToSentence(currentIndex);
    } else {
      audioCache.clear();
    }
  };

  coeiroinkAddrInput.onchange = (e) => {
    COEIROINK_ADDR = e.target.value.trim();
    localStorage.setItem('aozora_coeiroink_addr', COEIROINK_ADDR);
    updateSpeakerSelect();
    if (isPlaying) {
      jumpToSentence(currentIndex);
    } else {
      audioCache.clear();
    }
  };

  const closeBtn = document.getElementById('aozora-close-btn');
  const body = document.getElementById('aozora-panel-body');
  closeBtn.onclick = () => {
    if (body.style.display === 'none') {
      body.style.display = 'block';
      closeBtn.innerText = '[閉じる]';
      panel.style.width = '230px';
    } else {
      body.style.display = 'none';
      closeBtn.innerText = '[開く]';
      panel.style.width = '105px';
    }
  };
}

// 10. メイン初期化起動（サイト検出 + DOM待機 + SPA遷移対応）
function findMainTextElement(site = currentSite) {
  if (!site) return null;
  return queryFirst(site.mainTextSelectors);
}

function ensureControlPanel() {
  if (!document.getElementById('aozora-reader-panel')) {
    createControlPanel();
    return;
  }
  // サイト名が変わる可能性があるためタイトル表示を更新
  const titleSpan = document.getElementById('aozora-panel-title');
  if (titleSpan && currentSite) {
    titleSpan.textContent = `📖 ${currentSite.name} 朗読`;
  }
}

function bootReader() {
  currentSite = detectSite();
  if (!currentSite) {
    return false;
  }

  if (!findMainTextElement(currentSite)) {
    return false;
  }

  // 同一URLで既に初期化済みならスキップ
  if (initializedUrl === location.href && sentences.length > 0 && document.querySelector('.aozora_reader')) {
    ensureControlPanel();
    return true;
  }

  // SPA遷移・再初期化時は再生を止める
  if (isPlaying) {
    stopPlayback();
  }
  audioCache.clear();
  currentIndex = 0;

  const ok = initializeSentences();
  if (!ok) {
    return false;
  }

  ensureControlPanel();
  initializedUrl = location.href;
  log(`[${currentSite.name}] 朗読UIを起動しました。`);
  return true;
}

function waitAndBoot(maxAttempts = 40, intervalMs = 500) {
  let attempts = 0;
  const tryBoot = () => {
    attempts++;
    if (bootReader()) return;
    if (attempts < maxAttempts) {
      setTimeout(tryBoot, intervalMs);
    } else {
      // 最終的に本文がなければ静かに終了（目次ページ等）
      const site = detectSite();
      if (site) {
        log(`[${site.name}] 本文が見つからないため起動を見送りました（目次や作品ページの可能性）。`);
      }
    }
  };
  tryBoot();
}

// 初回起動
waitAndBoot();

// カクヨム等のSPA遷移・なろうの動的描画に追従
(function watchSpaNavigation() {
  let lastHref = location.href;
  let bootScheduled = false;

  const scheduleBoot = () => {
    if (bootScheduled) return;
    bootScheduled = true;
    setTimeout(() => {
      bootScheduled = false;
      waitAndBoot(30, 400);
    }, 200);
  };

  const onMaybeNavigated = () => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      initializedUrl = null;
      sentences = [];
      scheduleBoot();
      return;
    }

    // 同一URLでも本文が後から差し替わるケースを拾う
    const site = detectSite();
    if (site && !document.querySelector('.aozora_reader') && findMainTextElement(site)) {
      bootReader();
    }
  };

  // History API フック
  const wrapHistory = (type) => {
    const orig = history[type];
    if (typeof orig !== 'function') return;
    history[type] = function (...args) {
      const ret = orig.apply(this, args);
      onMaybeNavigated();
      return ret;
    };
  };
  try {
    wrapHistory('pushState');
    wrapHistory('replaceState');
  } catch (e) {
    // クロスオリジン等では無視
  }
  window.addEventListener('popstate', onMaybeNavigated);

  // フォールバック: 定期的に URL / 本文の変化を監視
  setInterval(onMaybeNavigated, 1500);
})();

// 九語系：介面文字與 AI 回覆語言。中文原文當基準，其他語言查表；查不到就顯示中文。
import { useSyncExternalStore } from 'react';
import { Preferences } from '@capacitor/preferences';

export type Locale = 'zh-Hant' | 'zh-HK' | 'zh-Hans' | 'en' | 'ja' | 'ko' | 'th' | 'vi' | 'id';

export const LOCALES: Array<{ id: Locale; label: string; native: string }> = [
  { id: 'zh-Hant', label: '繁體中文', native: '繁體中文' },
  { id: 'zh-HK', label: '繁體中文（香港）', native: '繁體中文（香港）' },
  { id: 'zh-Hans', label: '简体中文', native: '简体中文' },
  { id: 'en', label: 'English', native: 'English' },
  { id: 'ja', label: '日本語', native: '日本語' },
  { id: 'ko', label: '한국어', native: '한국어' },
  { id: 'th', label: 'ไทย', native: 'ไทย' },
  { id: 'vi', label: 'Tiếng Việt', native: 'Tiếng Việt' },
  { id: 'id', label: 'Bahasa Indonesia', native: 'Bahasa Indonesia' },
];

/** 給 AI 看的語言名稱 */
const LANG_NAME: Record<Locale, string> = {
  'zh-Hant': 'Traditional Chinese (Taiwan wording)',
  'zh-HK': 'Traditional Chinese (Hong Kong wording)',
  'zh-Hans': 'Simplified Chinese',
  en: 'English',
  ja: 'Japanese',
  ko: 'Korean',
  th: 'Thai',
  vi: 'Vietnamese',
  id: 'Indonesian',
};

/** 即時聽譯要翻成哪個語言 */
export function translateTarget(l: Locale = current): string {
  if (l.startsWith('zh')) return 'zh';
  return l;
}

type Row = [string, string, string, string, string, string, string, string];
// 欄位順序：zh-Hant, zh-Hans, en, ja, ko, th, vi, id
const IDX: Record<Locale, number> = {
  'zh-Hant': 0,
  'zh-HK': 0,
  'zh-Hans': 1,
  en: 2,
  ja: 3,
  ko: 4,
  th: 5,
  vi: 6,
  id: 7,
};

/** 香港用法只覆蓋少數幾條，其餘沿用繁體中文 */
const HK: Record<string, string> = {
  tab_chat: '對話',
  later: '遲啲再講',
  download: '下載',
};

const D: Record<string, Row> = {
  // 分頁
  tab_chat: ['對談', '对话', 'Chat', 'チャット', '채팅', 'แชท', 'Trò chuyện', 'Obrolan'],
  tab_roundtable: ['圓桌', '圆桌', 'Roundtable', '円卓', '원탁', 'โต๊ะกลม', 'Bàn tròn', 'Meja bundar'],
  tab_local: ['地端模型', '本地模型', 'On-device', 'オンデバイス', '온디바이스', 'โมเดลในเครื่อง', 'Mô hình máy', 'Model lokal'],
  tab_browser: ['瀏覽器', '浏览器', 'Browser', 'ブラウザ', '브라우저', 'เบราว์เซอร์', 'Trình duyệt', 'Peramban'],
  tab_settings: ['設定', '设置', 'Settings', '設定', '설정', 'ตั้งค่า', 'Cài đặt', 'Pengaturan'],
  tab_show: ['顯示分頁列', '显示分页栏', 'Show tabs', 'タブを表示', '탭 표시', 'แสดงแถบแท็บ', 'Hiện thanh tab', 'Tampilkan tab'],

  // 共用
  cancel: ['取消', '取消', 'Cancel', 'キャンセル', '취소', 'ยกเลิก', 'Hủy', 'Batal'],
  close: ['關閉', '关闭', 'Close', '閉じる', '닫기', 'ปิด', 'Đóng', 'Tutup'],
  collapse: ['收起', '收起', 'Collapse', '閉じる', '접기', 'ย่อ', 'Thu gọn', 'Tutup'],
  refresh: ['重新整理', '刷新', 'Refresh', '更新', '새로고침', 'รีเฟรช', 'Làm mới', 'Segarkan'],
  clear: ['清空', '清空', 'Clear', 'クリア', '지우기', 'ล้าง', 'Xóa hết', 'Kosongkan'],
  copy: ['複製', '复制', 'Copy', 'コピー', '복사', 'คัดลอก', 'Sao chép', 'Salin'],
  delete: ['刪除', '删除', 'Delete', '削除', '삭제', 'ลบ', 'Xóa', 'Hapus'],
  download: ['下載', '下载', 'Download', 'ダウンロード', '다운로드', 'ดาวน์โหลด', 'Tải xuống', 'Unduh'],
  stop: ['停止', '停止', 'Stop', '停止', '중지', 'หยุด', 'Dừng', 'Berhenti'],
  send: ['送出', '发送', 'Send', '送信', '보내기', 'ส่ง', 'Gửi', 'Kirim'],
  processing: ['處理中…', '处理中…', 'Working…', '処理中…', '처리 중…', 'กำลังทำงาน…', 'Đang xử lý…', 'Memproses…'],

  // 對談
  chat_empty: [
    '直接問，或用下面的工具：附一張圖、生一張圖、搜圖、查網路。',
    '直接问，或用下面的工具：附一张图、生成图片、搜图、查网络。',
    'Just ask, or use the tools below: attach an image, generate an image, search images, or look things up online.',
    'そのまま質問するか、下のツールを使ってください：画像を添付、画像生成、画像検索、ウェブ検索。',
    '바로 질문하거나 아래 도구를 쓰세요: 이미지 첨부, 이미지 생성, 이미지 검색, 인터넷 검색.',
    'ถามได้เลย หรือใช้เครื่องมือด้านล่าง: แนบรูป สร้างรูป ค้นรูป ค้นเว็บ',
    'Cứ hỏi, hoặc dùng công cụ bên dưới: đính ảnh, tạo ảnh, tìm ảnh, tra cứu web.',
    'Langsung tanya, atau pakai alat di bawah: lampirkan gambar, buat gambar, cari gambar, telusuri web.',
  ],
  attach_image: ['附加圖片', '附加图片', 'Attach image', '画像を添付', '이미지 첨부', 'แนบรูป', 'Đính ảnh', 'Lampirkan gambar'],
  gen_from_text: [
    '用下面打的字生成圖片',
    '用下面输入的文字生成图片',
    'Generate an image from the text below',
    '下の文章から画像を生成',
    '아래 글자로 이미지 생성',
    'สร้างรูปจากข้อความด้านล่าง',
    'Tạo ảnh từ chữ bên dưới',
    'Buat gambar dari teks di bawah',
  ],
  search_from_text: [
    '用下面打的字搜尋圖片',
    '用下面输入的文字搜索图片',
    'Search images with the text below',
    '下の文章で画像を検索',
    '아래 글자로 이미지 검색',
    'ค้นรูปด้วยข้อความด้านล่าง',
    'Tìm ảnh bằng chữ bên dưới',
    'Cari gambar dengan teks di bawah',
  ],
  web_on: ['查網路：開', '查网络：开', 'Web lookup: on', 'ウェブ検索：オン', '웹 검색: 켬', 'ค้นเว็บ: เปิด', 'Tra web: bật', 'Telusur web: aktif'],
  web_off: ['查網路：關', '查网络：关', 'Web lookup: off', 'ウェブ検索：オフ', '웹 검색: 끔', 'ค้นเว็บ: ปิด', 'Tra web: tắt', 'Telusur web: nonaktif'],
  clear_chat: ['清除對話', '清空对话', 'Clear chat', '会話を消去', '대화 지우기', 'ล้างแชท', 'Xóa hội thoại', 'Hapus obrolan'],
  auto_pick: ['自動（照設定挑）', '自动（按设置选）', 'Auto (by settings)', '自動（設定に従う）', '자동(설정대로)', 'อัตโนมัติ (ตามการตั้งค่า)', 'Tự động (theo cài đặt)', 'Otomatis (sesuai setelan)'],
  auto: ['自動', '自动', 'Auto', '自動', '자동', 'อัตโนมัติ', 'Tự động', 'Otomatis'],
  local_gemma: ['地端 · Gemma 4 E2B', '本地 · Gemma 4 E2B', 'On-device · Gemma 4 E2B', 'オンデバイス · Gemma 4 E2B', '온디바이스 · Gemma 4 E2B', 'ในเครื่อง · Gemma 4 E2B', 'Máy · Gemma 4 E2B', 'Lokal · Gemma 4 E2B'],
  not_downloaded: ['（未下載）', '（未下载）', ' (not downloaded)', '（未ダウンロード）', '(미다운로드)', ' (ยังไม่ดาวน์โหลด)', ' (chưa tải)', ' (belum diunduh)'],
  ask_placeholder: ['問 AI智能公司…', '问 AI智能公司…', 'Ask AI智能公司…', 'AI智能公司に質問…', 'AI智能公司에게 질문…', 'ถาม AI智能公司…', 'Hỏi AI智能公司…', 'Tanya AI智能公司…'],
  offline_local: [
    '目前沒有網路：一律使用地端能力',
    '目前没有网络：一律使用本地能力',
    'No network: everything runs on-device',
    'オフライン：すべてオンデバイスで実行',
    '네트워크 없음: 모두 온디바이스로 실행',
    'ไม่มีเน็ต: ใช้ความสามารถในเครื่องทั้งหมด',
    'Không có mạng: dùng toàn bộ khả năng trên máy',
    'Tanpa jaringan: semua dijalankan di perangkat',
  ],
  update_available: ['有新版本 {v}', '有新版本 {v}', 'New version {v}', '新バージョン {v}', '새 버전 {v}', 'มีเวอร์ชันใหม่ {v}', 'Có bản mới {v}', 'Versi baru {v}'],
  later: ['之後再說', '以后再说', 'Later', 'あとで', '나중에', 'ไว้ทีหลัง', 'Để sau', 'Nanti saja'],
  download_new: ['下載新版', '下载新版', 'Get update', '新バージョンを取得', '새 버전 받기', 'ดาวน์โหลดเวอร์ชันใหม่', 'Tải bản mới', 'Unduh versi baru'],
  live_listening: ['🎙 正在聽翻譯', '🎙 正在听译', '🎙 Listening & translating', '🎙 聞き取り翻訳中', '🎙 듣고 번역 중', '🎙 กำลังฟังและแปล', '🎙 Đang nghe và dịch', '🎙 Mendengar & menerjemahkan'],
  live_stop: ['停止聽譯', '停止听译', 'Stop listening', '聞き取りを停止', '듣기 중지', 'หยุดฟัง', 'Dừng nghe', 'Berhenti mendengar'],
  clear_confirm: [
    '要清掉整段對話嗎？清除後救不回來。',
    '要清空整段对话吗？清空后无法恢复。',
    'Clear the whole conversation? This cannot be undone.',
    '会話をすべて消しますか？元に戻せません。',
    '대화를 모두 지울까요? 되돌릴 수 없습니다.',
    'ล้างบทสนทนาทั้งหมดหรือไม่? กู้คืนไม่ได้',
    'Xóa toàn bộ hội thoại? Không thể hoàn tác.',
    'Hapus seluruh obrolan? Tidak bisa dibatalkan.',
  ],
  clear_all: ['全部清除', '全部清空', 'Clear all', 'すべて消去', '모두 지우기', 'ล้างทั้งหมด', 'Xóa tất cả', 'Hapus semua'],
  pick_image: ['選一張圖', '选一张图', 'Pick an image', '画像を選ぶ', '이미지 선택', 'เลือกรูป', 'Chọn một ảnh', 'Pilih gambar'],
  network_sources: ['網路資料來源（{n} 筆）', '网络资料来源（{n} 条）', 'Web sources ({n})', 'ウェブ資料（{n} 件）', '웹 자료 ({n}건)', 'แหล่งข้อมูลเว็บ ({n})', 'Nguồn web ({n})', 'Sumber web ({n})'],
  copy_msg: ['⧉ 複製', '⧉ 复制', '⧉ Copy', '⧉ コピー', '⧉ 복사', '⧉ คัดลอก', '⧉ Sao chép', '⧉ Salin'],
  delete_msg: ['✕ 刪除', '✕ 删除', '✕ Delete', '✕ 削除', '✕ 삭제', '✕ ลบ', '✕ Xóa', '✕ Hapus'],
  download_img: ['⬇ 下載', '⬇ 下载', '⬇ Download', '⬇ ダウンロード', '⬇ 다운로드', '⬇ ดาวน์โหลด', '⬇ Tải xuống', '⬇ Unduh'],
  download_this: ['下載這張', '下载这张', 'Download this', 'これをダウンロード', '이 이미지 다운로드', 'ดาวน์โหลดรูปนี้', 'Tải ảnh này', 'Unduh gambar ini'],
  auto_pick_model: ['自動挑模型', '自动选模型', 'Auto model pick', 'モデル自動選択', '모델 자동 선택', 'เลือกโมเดลอัตโนมัติ', 'Tự chọn mô hình', 'Pilih model otomatis'],
  need_image_bg: ['要去背要先附一張圖。', '要去背要先附一张图。', 'Attach an image first to remove its background.', '背景除去には画像が必要です。', '배경 제거에는 이미지가 필요합니다.', 'ต้องแนบรูปก่อนจึงจะลบพื้นหลังได้', 'Cần đính ảnh trước khi xóa nền.', 'Lampirkan gambar dulu untuk menghapus latar.'],
  need_image_up: ['要放大要先附一張圖。', '要放大要先附一张图。', 'Attach an image first to upscale it.', '拡大には画像が必要です。', '확대에는 이미지가 필요합니다.', 'ต้องแนบรูปก่อนจึงจะขยายได้', 'Cần đính ảnh trước khi phóng to.', 'Lampirkan gambar dulu untuk memperbesar.'],
  bg_done: [
    '去背完成，背景已變成透明。長按上面那張圖可以存下來。',
    '去背完成，背景已变成透明。长按上面的图片可以保存。',
    'Background removed. Long-press the image above to save it.',
    '背景を消しました。上の画像を長押しで保存できます。',
    '배경을 제거했습니다. 위 이미지를 길게 눌러 저장하세요.',
    'ลบพื้นหลังแล้ว กดค้างที่รูปด้านบนเพื่อบันทึก',
    'Đã xóa nền. Nhấn giữ ảnh bên trên để lưu.',
    'Latar dihapus. Tekan lama gambar di atas untuk menyimpan.',
  ],
  up_done: [
    '放大了（{w}×{h}）。長按上面那張圖可以存下來。',
    '放大了（{w}×{h}）。长按上面的图片可以保存。',
    'Upscaled to {w}×{h}. Long-press the image above to save it.',
    '{w}×{h} に拡大しました。上の画像を長押しで保存できます。',
    '{w}×{h}로 확대했습니다. 위 이미지를 길게 눌러 저장하세요.',
    'ขยายเป็น {w}×{h} แล้ว กดค้างที่รูปด้านบนเพื่อบันทึก',
    'Đã phóng to {w}×{h}. Nhấn giữ ảnh bên trên để lưu.',
    'Diperbesar ke {w}×{h}. Tekan lama gambar di atas untuk menyimpan.',
  ],
  up_progress: [
    '放大中，大圖要分塊跑，可能要一分鐘…',
    '放大中，大图要分块处理，可能要一分钟…',
    'Upscaling… large images run in tiles and may take a minute.',
    '拡大中…大きな画像は分割処理のため1分ほどかかります。',
    '확대 중… 큰 이미지는 분할 처리되어 1분 정도 걸립니다.',
    'กำลังขยาย… รูปใหญ่จะแบ่งประมวลผล อาจใช้เวลาราวหนึ่งนาที',
    'Đang phóng to… ảnh lớn chia khối, có thể mất một phút.',
    'Memperbesar… gambar besar diproses per blok, bisa satu menit.',
  ],
  translate_need: [
    '要翻譯要先打一段文字，例如「/翻譯 Good morning」。',
    '要翻译要先输入一段文字，例如「/翻译 Good morning」。',
    'Type the text to translate, e.g. “/translate Good morning”.',
    '翻訳する文章を入力してください（例：/翻訳 Good morning）。',
    '번역할 문장을 입력하세요 (예: /번역 Good morning).',
    'พิมพ์ข้อความที่จะแปล เช่น “/แปล Good morning”',
    'Nhập đoạn cần dịch, ví dụ “/dịch Good morning”.',
    'Ketik teks yang mau diterjemahkan, mis. “/terjemahkan Good morning”.',
  ],
  type_first: ['先打一句話，或把圖附上再問。', '先输入一句话，或附上图片再问。', 'Type a message, or attach an image first.', '文章を入力するか、画像を添付してください。', '문장을 입력하거나 이미지를 첨부하세요.', 'พิมพ์ข้อความ หรือแนบรูปก่อน', 'Nhập một câu, hoặc đính ảnh trước.', 'Ketik pesan, atau lampirkan gambar dulu.'],
  gen_need_text: ['先在下面打一句話，再按生圖。', '先在下面输入一句话，再点生成图片。', 'Type a description below, then tap generate.', '下に描述を入力してから生成を押してください。', '아래에 설명을 입력한 뒤 생성하세요.', 'พิมพ์คำอธิบายด้านล่างแล้วกดสร้างรูป', 'Nhập mô tả bên dưới rồi bấm tạo ảnh.', 'Ketik deskripsi di bawah lalu tekan buat gambar.'],
  search_need_text: ['先在下面打一句話，再按搜圖。', '先在下面输入一句话，再点搜图。', 'Type a keyword below, then tap image search.', '下にキーワードを入力して画像検索を押してください。', '아래에 검색어를 입력한 뒤 이미지 검색을 누르세요.', 'พิมพ์คำค้นด้านล่างแล้วกดค้นรูป', 'Nhập từ khóa bên dưới rồi bấm tìm ảnh.', 'Ketik kata kunci di bawah lalu tekan cari gambar.'],
  no_image_found: [
    '找不到圖，換個關鍵字試試（中文找不到就換英文）。',
    '找不到图片，换个关键词试试（中文找不到就换英文）。',
    'No images found. Try another keyword (English often works better).',
    '画像が見つかりません。別のキーワードをお試しください（英語が有効なことも）。',
    '이미지를 찾지 못했습니다. 다른 검색어를 써 보세요(영어가 나을 때가 있습니다).',
    'ไม่พบรูป ลองคำค้นอื่น (บางทีภาษาอังกฤษได้ผลกว่า)',
    'Không tìm thấy ảnh. Thử từ khóa khác (tiếng Anh thường tốt hơn).',
    'Gambar tidak ditemukan. Coba kata kunci lain ( Inggris sering lebih baik).',
  ],
  copied: ['已複製', '已复制', 'Copied', 'コピーしました', '복사했습니다', 'คัดลอกแล้ว', 'Đã sao chép', 'Disalin'],
  copy_failed: ['複製失敗，長按文字自己選取', '复制失败，长按文字自行选取', 'Copy failed. Long-press the text to select it.', 'コピーに失敗しました。長押しで選択してください。', '복사 실패. 길게 눌러 직접 선택하세요.', 'คัดลอกไม่สำเร็จ กดค้างเพื่อเลือกเอง', 'Sao chép thất bại. Nhấn giữ để tự chọn.', 'Gagal menyalin. Tekan lama untuk memilih sendiri.'],
  save_failed: ['存不下來', '保存失败', 'Could not save', '保存できません', '저장할 수 없습니다', 'บันทึกไม่ได้', 'Không lưu được', 'Gagal menyimpan'],
  web_offline_cloud: [
    '現在沒有網路，雲端模型連不上；先連上網路，或改用 /離線 交給地端大腦。',
    '现在没有网络，云端模型连不上；先连上网络，或改用 /离线 交给本地大脑。',
    'No network, so cloud models are unreachable. Connect first, or use /offline for the on-device brain.',
    'オフラインのためクラウドモデルに接続できません。接続するか /オフライン でオンデバイスを使ってください。',
    '네트워크가 없어 클라우드 모델에 연결할 수 없습니다. 연결하거나 /오프라인으로 온디바이스를 쓰세요.',
    'ไม่มีเน็ต เชื่อมต่อคลาวด์ไม่ได้ ต่อเน็ตก่อน หรือใช้ /ออฟไลน์ กับสมองในเครื่อง',
    'Không có mạng, không kết nối được mô hình đám mây. Hãy kết nối, hoặc dùng /offline cho bộ não trên máy.',
    'Tanpa jaringan, model cloud tidak terjangkau. Sambungkan dulu, atau pakai /offline untuk otak lokal.',
  ],
  local_not_ready: [
    '這次要用地端大腦，但它還沒下載。到「地端模型」下載 Gemma 4 E2B（2.4 GB），或到「設定」填一組雲端金鑰。',
    '这次要用本地大脑，但它还没下载。到「本地模型」下载 Gemma 4 E2B（2.4 GB），或到「设置」填一组云端密钥。',
    'The on-device brain is needed but not downloaded. Get Gemma 4 E2B (2.4 GB) in On-device, or add a cloud key in Settings.',
    'オンデバイス頭脳が必要ですが未ダウンロードです。オンデバイスで Gemma 4 E2B（2.4 GB）を取得するか、設定でクラウドキーを追加してください。',
    '온디바이스 두뇌가 필요하지만 아직 없습니다. 온디바이스에서 Gemma 4 E2B(2.4 GB)를 받거나 설정에서 클라우드 키를 넣으세요.',
    'ต้องใช้สมองในเครื่องแต่ยังไม่ได้ดาวน์โหลด ดาวน์โหลด Gemma 4 E2B (2.4 GB) ในหน้าต่างในเครื่อง หรือใส่คีย์คลาวด์ในตั้งค่า',
    'Cần bộ não trên máy nhưng chưa tải. Tải Gemma 4 E2B (2.4 GB) trong Mô hình máy, hoặc thêm khóa cloud trong Cài đặt.',
    'Otak lokal dibutuhkan tapi belum diunduh. Unduh Gemma 4 E2B (2.4 GB) di Model lokal, atau isi kunci cloud di Pengaturan.',
  ],
  tool_web_only: [
    '地端能力要裝到手機才能用（網頁預覽沒有原生層）。',
    '本地能力要装到手机上才能用（网页预览没有原生层）。',
    'On-device features need the phone app (the web preview has no native layer).',
    'オンデバイス機能はスマホアプリが必要です（ウェブプレビューにはネイティブ層がありません）。',
    '온디바이스 기능은 앱에서만 됩니다(웹 미리보기에는 네이티브 계층이 없습니다).',
    'ฟีเจอร์ในเครื่องต้องใช้แอปบนมือถือ (พรีวิวเว็บไม่มีชั้นเนทีฟ)',
    'Tính năng trên máy cần ứng dụng điện thoại (bản xem trước web không có lớp native).',
    'Fitur lokal butuh aplikasi ponsel (pratinjau web tanpa lapisan native).',
  ],
  listening_started: [
    '開始聽了，把手機放在旁邊。聽到的句子會一句一句放進對話；要停就說「停止聽翻譯」。',
    '开始听了，把手机放在旁边。听到的句子会一句句放进对话；要停就说「停止听译」。',
    'Listening. Put the phone nearby; each sentence lands in the chat. Say “stop listening” to stop.',
    '聞き取りを開始しました。スマホをそばに置いてください。文ごとに会話へ入ります。止めるときは「聞き取り停止」。',
    '듣기 시작했습니다. 휴대폰을 옆에 두세요. 문장마다 대화에 들어갑니다. 멈추려면 “듣기 중지”.',
    'เริ่มฟังแล้ว วางโทรศัพท์ไว้ใกล้ ๆ แต่ละประโยคจะเข้าสู่แชท พูดว่า “หยุดฟัง” เพื่อหยุด',
    'Đang nghe. Đặt điện thoại bên cạnh; từng câu sẽ vào hội thoại. Nói “dừng nghe” để dừng.',
    'Mulai mendengar. Letakkan ponsel di dekat; tiap kalimat masuk obrolan. Bilang “berhenti mendengar” untuk berhenti.',
  ],
  listening_stopped: ['已停止聽翻譯。', '已停止听译。', 'Stopped listening.', '聞き取りを停止しました。', '듣기를 중지했습니다.', 'หยุดฟังแล้ว', 'Đã dừng nghe.', 'Berhenti mendengar.'],
  listening_start_fail: ['開不起來：', '无法启动：', 'Could not start: ', '開始できません：', '시작할 수 없습니다: ', 'เริ่มไม่ได้: ', 'Không khởi động được: ', 'Tidak bisa memulai: '],
  live_need_model: [
    '即時聽譯的 SenseVoice 模型還沒下載。到「地端模型」找到「SenseVoice（中英日韓粵）」按安裝，裝好再回來按 🎙。',
    '即时听译的 SenseVoice 模型还没下载。到「本地模型」找到「SenseVoice（中英日韩粤）」点安装，装好再回来按 🎙。',
    'The SenseVoice model is not downloaded yet. Install “SenseVoice” on the On-device page, then tap 🎙 again.',
    '聞き取り翻訳用の SenseVoice モデルが未ダウンロードです。「オンデバイス」で「SenseVoice」をインストールしてから 🎙 を押してください。',
    '실시간 번역용 SenseVoice 모델이 없습니다. 「온디바이스」에서 SenseVoice를 설치한 뒤 🎙를 다시 눌러 주세요.',
    'ยังไม่มีโมเดล SenseVoice สำหรับแปลสด ติดตั้ง SenseVoice ที่หน้าโมเดลในเครื่องแล้วกด 🎙 ใหม่',
    'Chưa có mô hình SenseVoice. Cài SenseVoice ở trang Mô hình trên máy rồi bấm 🎙 lại.',
    'Model SenseVoice belum diunduh. Pasang SenseVoice di halaman Model Lokal lalu tekan 🎙 lagi.',
  ],

  // 0.11：按住說話、朗讀、聽譯紀錄
  tab_records: ['紀錄', '记录', 'Records', '記録', '기록', 'บันทึก', 'Bản ghi', 'Catatan'],
  dictate_start: ['說一句話變文字', '说一句话变文字', 'Speak to text', '話して文字に', '말해서 글자로', 'พูดเป็นข้อความ', 'Nói thành chữ', 'Bicara jadi teks'],
  dictate_listening: ['🎤 正在錄音，說完再按一次', '🎤 正在录音，说完再按一次', '🎤 Recording — tap again when done', '🎤 録音中。話し終えたらもう一度押す', '🎤 녹음 중 — 다 말하면 다시 누르세요', '🎤 กำลังอัดเสียง กดอีกครั้งเมื่อพูดจบ', '🎤 Đang ghi âm — nói xong bấm lần nữa', '🎤 Merekam — tekan lagi setelah selesai'],
  dictate_working: ['正在把錄音轉成文字…', '正在把录音转成文字…', 'Turning your recording into text…', '録音を文字にしています…', '녹음을 글자로 바꾸는 중…', 'กำลังแปลงเสียงเป็นข้อความ…', 'Đang chuyển bản ghi thành chữ…', 'Mengubah rekaman menjadi teks…'],
  dictate_fail: ['聽寫失敗：', '听写失败：', 'Dictation failed: ', '音声入力に失敗：', '받아쓰기 실패: ', 'ถอดเสียงไม่สำเร็จ: ', 'Ghi âm thành chữ thất bại: ', 'Dikte gagal: '],
  live_lang_label: ['即時聽譯語言', '即时听译语言', 'Live translation language', '聞き取り翻訳の言語', '실시간 번역 언어', 'ภาษาสำหรับแปลสด', 'Ngôn ngữ dịch trực tiếp', 'Bahasa terjemahan langsung'],
  live_lang_auto: ['自動偵測', '自动检测', 'Auto detect', '自動検出', '자동 감지', 'ตรวจจับอัตโนมัติ', 'Tự phát hiện', 'Deteksi otomatis'],
  live_lang_en: ['英文', '英文', 'English', '英語', '영어', 'อังกฤษ', 'Tiếng Anh', 'Inggris'],
  live_lang_zh: ['中文', '中文', 'Chinese', '中国語', '중국어', 'จีน', 'Tiếng Trung', 'Mandarin'],
  live_lang_ja: ['日文', '日文', 'Japanese', '日本語', '일본어', 'ญี่ปุ่น', 'Tiếng Nhật', 'Jepang'],
  live_lang_ko: ['韓文', '韩文', 'Korean', '韓国語', '한국어', 'เกาหลี', 'Tiếng Hàn', 'Korea'],
  speak_msg: ['🔊 唸出來', '🔊 念出来', '🔊 Read aloud', '🔊 読み上げ', '🔊 읽어 주기', '🔊 อ่านออกเสียง', '🔊 Đọc to', '🔊 Bacakan'],
  stop_speak: ['停止', '停止', 'Stop', '停止', '정지', 'หยุด', 'Dừng', 'Berhenti'],
  speak_done: ['正在唸。', '正在念。', 'Reading aloud.', '読み上げています。', '읽어 주는 중입니다.', 'กำลังอ่านออกเสียง', 'Đang đọc.', 'Sedang membacakan.'],
  tts_missing_lang: ['這台手機還沒裝這個語言的離線語音（到手機設定 → 文字轉語音下載），先唸原文或換語言。', '这台手机还没装这个语言的离线语音（到手机设置 → 文字转语音下载），先念原文或换语言。', 'This phone has no offline voice for that language. Install it in Settings → Text-to-speech, or read the original instead.', 'この言語のオフライン音声が入っていません（設定 → テキスト読み上げで追加）。原文を読むか言語を変えてください。', '이 언어의 오프라인 음성이 없습니다(설정 → 텍스트 음성 변환에서 설치). 원문을 읽거나 언어를 바꾸세요.', 'เครื่องนี้ยังไม่มีเสียงออฟไลน์ของภาษานี้ (ตั้งค่า → แปลงข้อความเป็นเสียง) ลองอ่านต้นฉบับหรือเปลี่ยนภาษา', 'Máy chưa có giọng đọc ngoại tuyến cho ngôn ngữ này (Cài đặt → Chuyển văn bản thành giọng nói).', 'Ponsel belum punya suara offline untuk bahasa ini (Setelan → Teks ke ucapan).'],
  live_autospeak: ['自動朗讀譯文', '自动朗读译文', 'Read translations aloud', '訳文を自動で読み上げ', '번역문 자동 읽기', 'อ่านคำแปลอัตโนมัติ', 'Tự đọc bản dịch', 'Bacakan terjemahan otomatis'],
  live_save: ['存成字幕', '存成字幕', 'Save transcript', '字幕として保存', '자막으로 저장', 'บันทึกคำบรรยาย', 'Lưu phụ đề', 'Simpan transkrip'],
  live_saved: ['已存到 {p}', '已存到 {p}', 'Saved to {p}', '{p} に保存しました', '{p}에 저장했습니다', 'บันทึกไว้ที่ {p}', 'Đã lưu vào {p}', 'Disimpan ke {p}'],
  live_save_fail: ['這場還沒有內容可以存。', '这场还没有内容可以存。', 'Nothing to save from this session yet.', 'このセッションには保存できる内容がありません。', '이 세션에는 저장할 내용이 없습니다.', 'เซสชันนี้ยังไม่มีอะไรให้บันทึก', 'Phiên này chưa có gì để lưu.', 'Sesi ini belum ada yang bisa disimpan.'],
  ocr_tool: ['掃描文字', '扫描文字', 'Scan text', '文字を読み取る', '글자 스캔', 'สแกนข้อความ', 'Quét chữ', 'Pindai teks'],
  ocr_working: ['正在辨識文字…', '正在识别文字…', 'Reading text…', '文字を読み取り中…', '글자 읽는 중…', 'กำลังอ่านข้อความ…', 'Đang đọc chữ…', 'Membaca teks…'],
  ocr_done: ['辨識完成（{n} 段）', '识别完成（{n} 段）', 'Done ({n} blocks)', '読み取り完了（{n} 段）', '완료 ({n} 단락)', 'เสร็จแล้ว ({n} ย่อหน้า)', 'Xong ({n} đoạn)', 'Selesai ({n} blok)'],
  ocr_empty: ['這張圖找不到文字。', '这张图找不到文字。', 'No text found in this image.', 'この画像には文字が見つかりません。', '이 이미지에서 글자를 찾지 못했습니다.', 'ไม่พบข้อความในภาพนี้', 'Không tìm thấy chữ trong ảnh này.', 'Tidak ada teks di gambar ini.'],
  ocr_fail: ['辨識文字失敗：', '识别文字失败：', 'Text recognition failed: ', '文字の読み取りに失敗：', '글자 인식 실패: ', 'อ่านข้อความไม่สำเร็จ: ', 'Nhận dạng chữ thất bại: ', 'Gagal mengenali teks: '],
  via_ocr: ['地端 · 掃描文字', '本地 · 扫描文字', 'On-device · OCR', 'オンデバイス · 文字読み取り', '온디바이스 · 글자 인식', 'ในเครื่อง · สแกนข้อความ', 'Máy · Quét chữ', 'Lokal · Pindai teks'],
  rag_tool: ['問我的紀錄', '问我的纪录', 'Ask my records', '記録に聞く', '내 기록에 묻기', 'ถามบันทึกของฉัน', 'Hỏi ghi chép của tôi', 'Tanya catatan saya'],
  rag_need_q: ['先在下面打你要問的問題，再按「問我的紀錄」。', '先在下面打你要问的问题，再按「问我的纪录」。', 'Type your question below, then tap "Ask my records".', '下に質問を入力してから「記録に聞く」を押してください。', '아래에 질문을 입력한 뒤 "내 기록에 묻기"를 누르세요.', 'พิมพ์คำถามด้านล่าง แล้วกด "ถามบันทึกของฉัน"', 'Gõ câu hỏi bên dưới rồi bấm "Hỏi ghi chép của tôi".', 'Ketik pertanyaan di bawah lalu tekan "Tanya catatan saya".'],
  rag_empty: ['紀錄裡還沒有相關內容，或紀錄搜尋模型還沒下載。', '纪录里还没有相关内容，或纪录搜索模型还没下载。', 'Nothing relevant in your records yet, or the search model is not downloaded.', '記録に関連する内容がないか、検索モデルが未ダウンロードです。', '기록에 관련 내용이 없거나 검색 모델을 내려받지 않았습니다.', 'ยังไม่มีเนื้อหาที่เกี่ยวข้อง หรือยังไม่ได้ดาวน์โหลดโมเดลค้นหา', 'Chưa có nội dung liên quan hoặc chưa tải mô hình tìm kiếm.', 'Belum ada isi yang relevan atau model pencarian belum diunduh.'],
  rag_hits: ['找到 {n} 段相關紀錄，正在整理答案…', '找到 {n} 段相关纪录，正在整理答案…', 'Found {n} relevant entries, writing the answer…', '{n} 件の関連記録が見つかりました。回答を作成中…', '관련 기록 {n}건을 찾았습니다. 답변을 정리하는 중…', 'พบ {n} รายการที่เกี่ยวข้อง กำลังเรียบเรียงคำตอบ…', 'Tìm thấy {n} mục liên quan, đang soạn câu trả lời…', 'Menemukan {n} catatan relevan, menyusun jawaban…'],
  via_rag: ['地端 · 問我的紀錄', '本地 · 问我的纪录', 'On-device · Ask records', 'オンデバイス · 記録に聞く', '온디바이스 · 내 기록', 'ในเครื่อง · ถามบันทึก', 'Máy · Hỏi ghi chép', 'Lokal · Tanya catatan'],
  rag_no_local: ['這是找到的相關紀錄（地端大腦還沒下載，先給你原文）：', '这是找到的相关纪录（本地大脑还没下载，先给你原文）：', 'Here are the matching entries (on-device brain not downloaded, showing raw text):', '見つかった関連記録です（オンデバイスの頭脳が未ダウンロードのため原文を表示）：', '찾은 관련 기록입니다 (온디바이스 두뇌 미다운로드, 원문 표시):', 'รายการที่เกี่ยวข้อง (ยังไม่ได้ดาวน์โหลดสมองในเครื่อง แสดงข้อความต้นฉบับ):', 'Các mục liên quan (chưa tải bộ não trên máy, hiển thị nguyên văn):', 'Catatan yang cocok (otak lokal belum diunduh, menampilkan teks asli):'],
  records_title: ['聽譯紀錄', '听译记录', 'Transcripts', '聞き取り記録', '받아쓰기 기록', 'บันทึกการฟัง', 'Bản ghi nghe', 'Catatan transkrip'],
  records_empty: ['還沒有紀錄。開一次即時聽譯，講幾句話就會自動存進來。', '还没有记录。开一次即时听译，讲几句话就会自动存进来。', 'No records yet. Start live listening and every sentence is saved here.', 'まだ記録がありません。聞き取り翻訳を一度使うと文ごとに保存されます。', '기록이 없습니다. 실시간 듣기를 한 번 켜면 문장마다 저장됩니다.', 'ยังไม่มีบันทึก เปิดฟังสดสักครั้ง ทุกประโยคจะถูกบันทึกไว้', 'Chưa có bản ghi. Bật nghe trực tiếp một lần, mỗi câu sẽ được lưu.', 'Belum ada catatan. Nyalakan dengar langsung sekali, tiap kalimat tersimpan.'],
  records_lines: ['{n} 句', '{n} 句', '{n} lines', '{n} 文', '{n}문장', '{n} ประโยค', '{n} câu', '{n} baris'],
  records_export_txt: ['匯出 txt', '导出 txt', 'Export txt', 'txt に書き出す', 'txt 내보내기', 'ส่งออก txt', 'Xuất txt', 'Ekspor txt'],
  records_export_srt: ['匯出 srt', '导出 srt', 'Export srt', 'srt に書き出す', 'srt 내보내기', 'ส่งออก srt', 'Xuất srt', 'Ekspor srt'],
  records_delete: ['刪除', '删除', 'Delete', '削除', '삭제', 'ลบ', 'Xóa', 'Hapus'],
  records_delete_confirm: ['確定要刪掉這份紀錄嗎？', '确定要删掉这份记录吗？', 'Delete this transcript?', 'この記録を削除しますか？', '이 기록을 삭제할까요?', 'ลบบันทึกนี้หรือไม่', 'Xóa bản ghi này?', 'Hapus transkrip ini?'],
  records_export_done: ['已匯出到 {p}', '已导出到 {p}', 'Exported to {p}', '{p} に書き出しました', '{p}에 내보냈습니다', 'ส่งออกไปที่ {p}', 'Đã xuất ra {p}', 'Diekspor ke {p}'],
  records_export_fail: ['匯出失敗，稍後再試。', '导出失败，稍后重试。', 'Export failed. Try again later.', '書き出しに失敗しました。', '내보내기에 실패했습니다.', 'ส่งออกไม่สำเร็จ ลองใหม่ภายหลัง', 'Xuất thất bại, thử lại sau.', 'Ekspor gagal, coba lagi nanti.'],
  records_engine: ['引擎', '引擎', 'Engine', 'エンジン', '엔진', 'เอนจิน', 'Bộ máy', 'Mesin'],

  // 地端模型頁
  unlock_required: ['地端模型要解鎖才能用', '本地模型要解锁才能用', 'Unlock to use on-device models', 'オンデバイスを使うには解除が必要', '온디바이스를 쓰려면 해제 필요', 'ปลดล็อกเพื่อใช้โมเดลในเครื่อง', 'Mở khóa để dùng mô hình trên máy', 'Buka kunci untuk memakai model lokal'],
  unlocked: ['已解鎖', '已解锁', 'Unlocked', '解除済み', '해제됨', 'ปลดล็อกแล้ว', 'Đã mở khóa', 'Terbuka'],
  unlock_trial: ['測試解鎖', '测试解锁', 'Trial unlock', 'お試し解除', '체험 해제', 'ปลดล็อกทดลอง', 'Mở khóa thử', 'Buka uji coba'],
  unlock_paid: ['藍新付款', '蓝新付款', 'NewebPay', 'NewebPay 決済', 'NewebPay 결제', 'ชำระผ่าน NewebPay', 'Thanh toán NewebPay', 'Pembayaran NewebPay'],
  unlock_source: ['解鎖來源：{s}', '解锁来源：{s}', 'Unlocked via: {s}', '解除方法：{s}', '해제 경로: {s}', 'ช่องทางปลดล็อก: {s}', 'Nguồn mở khóa: {s}', 'Sumber buka kunci: {s}'],
  unlock_cancel: ['取消解鎖', '取消解锁', 'Remove unlock', '解除を取り消す', '해제 취소', 'ยกเลิกการปลดล็อก', 'Hủy mở khóa', 'Batalkan buka kunci'],
  unlock_body: [
    '一次買斷 99 元，解鎖後所有地端模型都能下載、在手機上跑，不上網也能用、不扣任何點數。',
    '一次买断 99 元，解锁后所有本地模型都能下载、在手机上运行，不上网也能用、不扣任何点数。',
    'One-time NT$99 unlocks every on-device model — runs on the phone, works offline, costs no credits.',
    '買い切り99元で全オンデバイスモデルが使えます。オフラインでも動作し、クレジットも消費しません。',
    '1회 99위안으로 모든 온디바이스 모델을 사용할 수 있습니다. 오프라인에서도 되고 크레딧도 들지 않습니다.',
    'จ่ายครั้งเดียว 99 บาท ปลดล็อกโมเดลในเครื่องทั้งหมด ใช้ออฟไลน์ได้ ไม่หักเครดิต',
    'Mua một lần 99 Đài tệ, mở khóa mọi mô hình trên máy: chạy offline, không tốn credit.',
    'Sekali bayar NT$99 membuka semua model lokal: jalan offline, tanpa memakai kredit.',
  ],
  buy_block: ['買斷 99 元（藍新付款，下一版開放）', '买断 99 元（蓝新付款，下一版开放）', 'Buy NT$99 (NewebPay, coming next version)', '99元で購入（NewebPay、次版で公開）', '99위안 구매(NewebPay, 다음 버전)', 'ซื้อ 99 บาท (NewebPay เปิดเวอร์ชันหน้า)', 'Mua 99 Đài tệ (NewebPay, bản sau)', 'Beli NT$99 (NewebPay, versi berikutnya)'],
  storage_title: ['模型佔用空間', '模型占用空间', 'Model storage', 'モデルの容量', '모델 저장 공간', 'พื้นที่โมเดล', 'Dung lượng mô hình', 'Ruang model'],
  storage_used: ['已用 {u}', '已用 {u}', 'Used {u}', '使用中 {u}', '사용 {u}', 'ใช้ไป {u}', 'Đã dùng {u}', 'Terpakai {u}'],
  storage_free: [' · 手機還剩 {f}', ' · 手机还剩 {f}', ' · {f} free', ' · 空き {f}', ' · 남은 공간 {f}', ' · เหลือ {f}', ' · còn trống {f}', ' · sisa {f}'],
  storage_reading: ['讀取中…', '读取中…', 'Reading…', '読み込み中…', '읽는 중…', 'กำลังอ่าน…', 'Đang đọc…', 'Membaca…'],
  storage_web: ['網頁預覽看不到手機空間。', '网页预览看不到手机空间。', 'Storage is only visible in the phone app.', 'ウェブプレビューでは容量を表示できません。', '웹 미리보기에서는 저장 공간을 볼 수 없습니다.', 'พรีวิวเว็บดูพื้นที่มือถือไม่ได้', 'Bản xem trước web không xem được dung lượng.', 'Pratinjau web tidak menampilkan ruang penyimpanan.'],
  clear_models: ['清除全部模型', '清空全部模型', 'Delete all models', '全モデルを削除', '모든 모델 삭제', 'ลบโมเดลทั้งหมด', 'Xóa tất cả mô hình', 'Hapus semua model'],
  clearing: ['清除中…', '清除中…', 'Deleting…', '削除中…', '삭제 중…', 'กำลังลบ…', 'Đang xóa…', 'Menghapus…'],
  clear_models_confirm: [
    '全部地端模型都會刪掉（含 SenseVoice、翻譯語言包、離線大腦），之後要重新下載。確定嗎？',
    '全部本地模型都会删除（含 SenseVoice、翻译语言包、离线大脑），之后要重新下载。确定吗？',
    'Every on-device model will be deleted (SenseVoice, translation packs, offline brain). You will need to download them again. Continue?',
    'すべてのオンデバイスモデルを削除します（SenseVoice、翻訳パック、オフライン頭脳を含む）。再ダウンロードが必要です。よろしいですか？',
    '모든 온디바이스 모델이 삭제됩니다(SenseVoice, 번역 팩, 오프라인 두뇌 포함). 다시 받아야 합니다. 계속할까요?',
    'โมเดลในเครื่องทั้งหมดจะถูกลบ (รวม SenseVoice ชุดแปล และสมองออฟไลน์) ต้องดาวน์โหลดใหม่ ดำเนินการหรือไม่?',
    'Mọi mô hình trên máy sẽ bị xóa (SenseVoice, gói dịch, bộ não offline). Sẽ phải tải lại. Tiếp tục?',
    'Semua model lokal akan dihapus (SenseVoice, paket terjemahan, otak offline). Harus unduh ulang. Lanjut?',
  ],
  clear_confirm_yes: ['確定清除', '确认清空', 'Delete all', '削除する', '삭제', 'ยืนยันลบ', 'Xóa', 'Hapus'],
  how_to: ['怎麼用', '怎么用', 'How to use', '使い方', '사용법', 'วิธีใช้', 'Cách dùng', 'Cara pakai'],
  how_to_body: [
    '這裡只負責下載與管理模型。下載好之後，所有功能都在「對談」頁用講的：去背、放大、生圖、翻譯、即時聽翻譯、上網查資料，語言模型會自己挑對應的能力。',
    '这里只负责下载与管理模型。下载好之后，所有功能都在「对话」页用说的：去背、放大、生图、翻译、即时听译、上网查资料，语言模型会自己选对应能力。',
    'This page only downloads and manages models. Once downloaded, everything runs from the Chat page by just asking: background removal, upscaling, image generation, translation, live translation, web lookup — the model picks the right capability.',
    'ここはモデルのダウンロードと管理だけです。取得後は「チャット」で話しかけるだけ：背景除去、拡大、画像生成、翻訳、聞き取り翻訳、ウェブ検索をモデルが選びます。',
    '여기서는 모델 다운로드와 관리만 합니다. 받은 뒤에는 채팅에서 말만 하면 됩니다: 배경 제거, 확대, 이미지 생성, 번역, 실시간 번역, 웹 검색을 모델이 골라 줍니다.',
    'หน้านี้ใช้ดาวน์โหลดและจัดการโมเดลเท่านั้น หลังดาวน์โหลดแล้ว ทุกอย่างทำจากหน้าแชทเพียงพูด: ลบพื้นหลัง ขยาย สร้างรูป แปล แปลสด ค้นเว็บ โมเดลจะเลือกเอง',
    'Trang này chỉ tải và quản lý mô hình. Sau khi tải, mọi thứ chạy từ trang Trò chuyện bằng cách nói: xóa nền, phóng to, tạo ảnh, dịch, dịch trực tiếp, tra web — mô hình tự chọn.',
    'Halaman ini hanya untuk mengunduh dan mengelola model. Setelah terunduh, semua dijalankan dari obrolan: hapus latar, perbesar, buat gambar, terjemah, terjemah langsung, telusur web — model memilih sendiri.',
  ],
  errlog: ['錯誤紀錄', '错误记录', 'Error log', 'エラーログ', '오류 기록', 'บันทึกข้อผิดพลาด', 'Nhật ký lỗi', 'Log galat'],
  errlog_body: [
    '地端功能如果閃退或出錯，原因會記在這裡。重現一次後回來按「重新整理」，就能看到是哪一步掛掉。',
    '本地功能如果闪退或出错，原因会记录在这里。重现一次后回来点「刷新」，就能看到哪一步出问题。',
    'If an on-device feature crashes or fails, the reason lands here. Reproduce it, come back, and tap Refresh.',
    'オンデバイス機能が落ちたり失敗したら、ここに理由が残ります。再現してから「更新」を押してください。',
    '온디바이스 기능이 죽거나 실패하면 이유가 여기에 남습니다. 재현 후 새로고침하세요.',
    'ถ้าฟีเจอร์ในเครื่องล้มหรือพลาด เหตุผลจะอยู่ที่นี่ ทำซ้ำแล้วกลับมากดรีเฟรช',
    'Nếu tính năng trên máy lỗi, lý do ghi ở đây. Tái hiện rồi quay lại bấm Làm mới.',
    'Jika fitur lokal gagal, alasannya tercatat di sini. Ulangi lalu tekan Segarkan.',
  ],
  no_errlog: ['目前沒有錯誤紀錄。', '目前没有错误记录。', 'No errors logged.', 'エラーはありません。', '오류 기록이 없습니다.', 'ยังไม่มีข้อผิดพลาด', 'Chưa có lỗi nào.', 'Belum ada galat.'],
  device_check: ['這台手機跑不跑得動', '这台手机跑不跑得动', 'Can this phone run it?', 'この端末で動くか', '이 휴대폰에서 돌아갈까요?', 'มือถือเครื่องนี้ไหวไหม', 'Máy này chạy được không?', 'Apakah ponsel ini sanggup?'],
  device_line: ['裝置：{d}', '设备：{d}', 'Device: {d}', '端末：{d}', '기기: {d}', 'อุปกรณ์: {d}', 'Thiết bị: {d}', 'Perangkat: {d}'],
  unknown: ['未知', '未知', 'unknown', '不明', '알 수 없음', 'ไม่ทราบ', 'không rõ', 'tidak diketahui'],
  mem_line: ['記憶體：總 {t} GB · 可用 {a} GB · {c} 核心', '内存：总 {t} GB · 可用 {a} GB · {c} 核', 'Memory: {t} GB total · {a} GB free · {c} cores', 'メモリ：合計 {t} GB · 空き {a} GB · {c} コア', '메모리: 총 {t} GB · 여유 {a} GB · {c} 코어', 'หน่วยความจำ: รวม {t} GB · ว่าง {a} GB · {c} คอร์', 'Bộ nhớ: tổng {t} GB · trống {a} GB · {c} nhân', 'Memori: total {t} GB · bebas {a} GB · {c} inti'],
  native_line: ['原生推論：', '原生推理：', 'Native inference: ', 'ネイティブ推論：', '네이티브 추론: ', 'การประมวลผลเนทีฟ: ', 'Suy luận native: ', 'Inferensi native: '],
  available: ['可用', '可用', 'available', '利用可', '사용 가능', 'ใช้ได้', 'dùng được', 'tersedia'],
  unavailable: ['不可用', '不可用', 'unavailable', '利用不可', '사용 불가', 'ใช้ไม่ได้', 'không dùng được', 'tidak tersedia'],
  checking: ['檢查中…', '检查中…', 'Checking…', '確認中…', '확인 중…', 'กำลังตรวจ…', 'Đang kiểm tra…', 'Memeriksa…'],
  device_web: ['網頁預覽看不到這台手機的規格，裝到手機才會顯示。', '网页预览看不到这台手机的规格，装到手机才会显示。', 'Phone specs show only in the app.', 'ウェブプレビューでは端末情報を表示できません。', '웹 미리보기에서는 기기 정보를 볼 수 없습니다.', 'พรีวิวเว็บดูสเปกมือถือไม่ได้', 'Bản xem trước web không hiện cấu hình máy.', 'Spesifikasi hanya tampil di aplikasi.'],
  st_not_downloaded: ['未下載', '未下载', 'Not downloaded', '未ダウンロード', '미다운로드', 'ยังไม่ดาวน์โหลด', 'Chưa tải', 'Belum diunduh'],
  st_downloading: ['下載中', '下载中', 'Downloading', 'ダウンロード中', '다운로드 중', 'กำลังดาวน์โหลด', 'Đang tải', 'Mengunduh'],
  st_installed: ['已下載', '已下载', 'Downloaded', 'ダウンロード済み', '다운로드됨', 'ดาวน์โหลดแล้ว', 'Đã tải', 'Terunduh'],
  sp_slow: ['卡鈍', '卡顿', 'Slow', '重い', '느림', 'หน่วง', 'Chậm', 'Berat'],
  sp_ok: ['可用', '可用', 'Usable', '普通', '보통', 'พอใช้', 'Tạm được', 'Cukup'],
  sp_fast: ['順暢', '流畅', 'Smooth', '快適', '쾌적', 'ลื่น', 'Mượt', 'Lancar'],
  model_settings: ['⚙ 細項設定', '⚙ 详细设置', '⚙ Settings', '⚙ 詳細設定', '⚙ 세부 설정', '⚙ ตั้งละเอียด', '⚙ Cài chi tiết', '⚙ Setelan rinci'],
  has_update: [' · 有新版本 v{v}', ' · 有新版本 v{v}', ' · update v{v} available', ' · 新バージョン v{v}', ' · 새 버전 v{v}', ' · มี v{v} ใหม่', ' · có bản v{v}', ' · ada v{v} baru'],
  about_size: ['約 {x}', '约 {x}', '~{x}', '約 {x}', '약 {x}', 'ประมาณ {x}', 'khoảng {x}', '±{x}'],
  dl_progress: ['下載中 {p}', '下载中 {p}', 'Downloading {p}', 'ダウンロード中 {p}', '다운로드 중 {p}', 'กำลังดาวน์โหลด {p}', 'Đang tải {p}', 'Mengunduh {p}'],
  update_to: ['更新到 v{v}', '更新到 v{v}', 'Update to v{v}', 'v{v} に更新', 'v{v}로 업데이트', 'อัปเดตเป็น v{v}', 'Cập nhật lên v{v}', 'Perbarui ke v{v}'],
  updating: ['更新中…', '更新中…', 'Updating…', '更新中…', '업데이트 중…', 'กำลังอัปเดต…', 'Đang cập nhật…', 'Memperbarui…'],
  downloading: ['下載中…', '下载中…', 'Downloading…', 'ダウンロード中…', '다운로드 중…', 'กำลังดาวน์โหลด…', 'Đang tải…', 'Mengunduh…'],
  locked: ['🔒 未解鎖', '🔒 未解锁', '🔒 Locked', '🔒 未解除', '🔒 잠김', '🔒 ล็อก', '🔒 Chưa mở', '🔒 Terkunci'],
  mem_low: ['記憶體不足', '内存不足', 'Not enough RAM', 'メモリ不足', '메모리 부족', 'หน่วยความจำไม่พอ', 'Thiếu bộ nhớ', 'RAM kurang'],
  not_uploaded: ['施工中（模型檔還沒上架）', '施工中（模型文件还没上架）', 'Coming soon (files not published)', '準備中（ファイル未公開）', '준비 중(파일 미공개)', 'กำลังเตรียม (ไฟล์ยังไม่เปิด)', 'Sắp có (tệp chưa mở)', 'Segera (berkas belum terbit)'],
  stop_download: ['停止下載', '停止下载', 'Stop download', 'ダウンロード停止', '다운로드 중지', 'หยุดดาวน์โหลด', 'Dừng tải', 'Hentikan unduhan'],
  dl_stopped: ['已停止下載，之後再按一次會從斷點接續。', '已停止下载，之后再点一次会从断点续传。', 'Download stopped. Tap again to resume where it left off.', 'ダウンロードを停止しました。もう一度押すと続きから再開します。', '다운로드를 중지했습니다. 다시 누르면 이어받습니다.', 'หยุดดาวน์โหลดแล้ว กดอีกครั้งเพื่อทำต่อจากจุดเดิม', 'Đã dừng tải. Bấm lại để tải tiếp.', 'Unduhan dihentikan. Tekan lagi untuk melanjutkan.'],
  upd_avail_wifi: ['有 {n} 顆模型有新版本；連上 Wi-Fi 會自動更新。', '有 {n} 个模型有新版本；连上 Wi-Fi 会自动更新。', '{n} model update(s) available; they install automatically on Wi-Fi.', '{n} 個のモデルに新バージョンがあります。Wi-Fi 接続時に自動更新します。', '{n}개 모델에 새 버전이 있습니다. Wi-Fi 연결 시 자동 업데이트합니다.', 'มี {n} โมเดลเวอร์ชันใหม่ จะอัปเดตอัตโนมัติเมื่อต่อ Wi-Fi', 'Có {n} mô hình bản mới; sẽ tự cập nhật khi có Wi-Fi.', 'Ada {n} pembaruan model; otomatis saat Wi-Fi.'],
  upd_running: ['正在自動更新「{n}」到 v{v}…', '正在自动更新「{n}」到 v{v}…', 'Auto-updating “{n}” to v{v}…', '「{n}」を v{v} に自動更新中…', '“{n}”을 v{v}로 자동 업데이트 중…', 'กำลังอัปเดต “{n}” เป็น v{v}…', 'Đang tự cập nhật “{n}” lên v{v}…', 'Memperbarui “{n}” ke v{v}…'],
  upd_done: ['模型已更新到最新版。', '模型已更新到最新版。', 'Models are up to date.', 'モデルは最新です。', '모델이 최신 상태입니다.', 'โมเดลเป็นเวอร์ชันล่าสุดแล้ว', 'Mô hình đã là bản mới nhất.', 'Model sudah versi terbaru.'],
  cleared_size: ['已清掉 {x} 的模型。', '已清掉 {x} 的模型。', 'Freed {x} of models.', '{x} のモデルを削除しました。', '모델 {x}를 삭제했습니다.', 'ลบโมเดลไป {x}', 'Đã xóa {x} mô hình.', 'Menghapus {x} model.'],
  need_unlock_dl: ['地端模型要解鎖後才能下載。', '本地模型要解锁后才能下载。', 'Unlock on-device models before downloading.', 'ダウンロードには解除が必要です。', '다운로드하려면 잠금 해제가 필요합니다.', 'ต้องปลดล็อกก่อนดาวน์โหลด', 'Cần mở khóa trước khi tải.', 'Buka kunci dulu sebelum mengunduh.'],
  list_fail: ['讀不到模型清單', '读取不到模型清单', 'Could not read the model list', 'モデル一覧を読めません', '모델 목록을 읽을 수 없습니다', 'อ่านรายการโมเดลไม่ได้', 'Không đọc được danh sách mô hình', 'Gagal membaca daftar model'],
  delete_fail: ['刪不掉', '删除失败', 'Could not delete', '削除できません', '삭제할 수 없습니다', 'ลบไม่ได้', 'Không xóa được', 'Gagal menghapus'],
  clear_fail: ['清不掉', '清不掉', 'Could not clear', '削除できません', '지울 수 없습니다', 'ล้างไม่ได้', 'Không xóa được', 'Gagal membersihkan'],
  download_fail: ['下載失敗', '下载失败', 'Download failed', 'ダウンロード失敗', '다운로드 실패', 'ดาวน์โหลดไม่สำเร็จ', 'Tải thất bại', 'Unduhan gagal'],

  // 模型說明
  note_modnet: ['需要 1 GB 可用記憶體', '需要 1 GB 可用内存', 'Needs 1 GB free RAM', '空きメモリ 1 GB が必要', '여유 메모리 1 GB 필요', 'ต้องมี RAM ว่าง 1 GB', 'Cần 1 GB RAM trống', 'Butuh 1 GB RAM bebas'],
  note_esrgan: ['4 倍放大，大圖分塊跑，約十幾秒到一分鐘', '4 倍放大，大图分块处理，约十几秒到一分钟', '4× upscale, tiled for large images; seconds to a minute', '4倍拡大。大きな画像は分割処理で数十秒〜1分', '4배 확대, 큰 이미지는 분할 처리로 수십 초~1분', 'ขยาย 4 เท่า รูปใหญ่แบ่งบล็อก ใช้เวลาหลักสิบวินาทีถึงหนึ่งนาที', 'Phóng 4×, ảnh lớn chia khối, vài chục giây đến một phút', 'Perbesar 4×, gambar besar per blok, puluhan detik sampai semenit'],
  note_embed: ['把紀錄變成可以搜尋的向量，約吃 2 GB 記憶體', '把纪录变成可以搜索的向量，约吃 2 GB 内存', 'Turns records into searchable vectors, about 2 GB RAM', '記録を検索できるベクトルに変換。約 2 GB のメモリを使用', '기록을 검색 가능한 벡터로 변환, 약 2 GB 메모리 사용', 'แปลงบันทึกเป็นเวกเตอร์ที่ค้นหาได้ ใช้หน่วยความจำราว 2 GB', 'Biến ghi chép thành vector tìm kiếm được, dùng khoảng 2 GB RAM', 'Mengubah catatan menjadi vektor yang bisa dicari, sekitar 2 GB RAM'],
  note_gemma: [
    '沒網路時的對談大腦。下載 2.4 GB，跑起來占用約 3 GB 記憶體，建議 8 GB 以上機型',
    '没网络时的对话大脑。下载 2.4 GB，运行占用约 3 GB 内存，建议 8 GB 以上机型',
    'The offline chat brain. 2.4 GB download, ~3 GB RAM; 8 GB phones recommended',
    'オフライン時の対話頭脳。2.4 GB ダウンロード、約 3 GB のメモリを使用。8 GB 以上の端末を推奨',
    '오프라인 대화 두뇌. 2.4 GB 다운로드, 약 3 GB 메모리 사용. 8 GB 이상 권장',
    'สมองสนทนาออฟไลน์ ดาวน์โหลด 2.4 GB ใช้ RAM ราว 3 GB แนะนำเครื่อง 8 GB ขึ้นไป',
    'Bộ não trò chuyện offline. Tải 2.4 GB, dùng ~3 GB RAM; nên có máy 8 GB',
    'Otak obrolan offline. Unduh 2.4 GB, pakai ~3 GB RAM; disarankan ponsel 8 GB',
  ],
  note_sensevoice: ['中英日韓粵都聽得懂；第一次要下載約 239 MB，8 GB 以上的機型跑得更順', '中英日韩粤都听得懂；首次需下载约 239 MB，8 GB 以上机型更顺畅', 'Understands Chinese, English, Japanese, Korean and Cantonese. ~239 MB first download; 8 GB phones run smoother', '中英日韓広東語に対応。初回約 239 MB ダウンロード。8 GB 以上の端末推奨', '중·영·일·한·광둥어 인식. 첫 다운로드 약 239 MB. 8 GB 이상 권장', 'เข้าใจจีน อังกฤษ ญี่ปุ่น เกาหลี และกวางตุ้ง ดาวน์โหลดครั้งแรกประมาณ 239 MB', 'Hiểu tiếng Trung, Anh, Nhật, Hàn và Quảng Đông. Tải lần đầu ~239 MB', 'Paham Mandarin, Inggris, Jepang, Korea, dan Kanton. Unduh awal ~239 MB'],
  up_tool: ['放大照片', '放大照片', 'Upscale photo', '写真を拡大', '사진 확대', 'ขยายรูป', 'Phóng to ảnh', 'Perbesar foto'],
  up_need_model: ['放大模型還沒下載。到「地端模型」下載 4x-UltraSharp（約 67 MB）再回來按一次。', '放大模型还没下载。到「地端模型」下载 4x-UltraSharp（约 67 MB）再回来按一次。', 'The upscale model is not downloaded yet. Get 4x-UltraSharp (~67 MB) on the Local Models page, then tap again.', '拡大モデルが未ダウンロードです。「ローカルモデル」で 4x-UltraSharp（約 67 MB）を取得してから再度お試しください。', '확대 모델이 아직 없습니다. 「로컬 모델」에서 4x-UltraSharp(약 67 MB)를 받은 뒤 다시 눌러 주세요.', 'ยังไม่มีโมเดลขยายภาพ ไปโหลด 4x-UltraSharp (ราว 67 MB) ที่หน้าโมเดลในเครื่องแล้วกดใหม่', 'Chưa có mô hình phóng to. Tải 4x-UltraSharp (~67 MB) ở trang Mô hình trên máy rồi bấm lại.', 'Model pembesar belum diunduh. Unduh 4x-UltraSharp (~67 MB) di halaman Model Lokal lalu coba lagi.'],
  up_fail: ['放大失敗：', '放大失败：', 'Upscale failed: ', '拡大に失敗：', '확대 실패: ', 'ขยายไม่สำเร็จ: ', 'Phóng to thất bại: ', 'Gagal memperbesar: '],
  note_bonsai: [
    '下載約 4 GB，512×512 生圖，一張 4 步約一分鐘；尖峰約 3 GB 記憶體，建議 8 GB 以上機型',
    '下载约 4 GB，512×512 生图，一张 4 步约一分钟；峰值约 3 GB 内存，建议 8 GB 以上机型',
    '~4 GB download. 512×512 in 4 steps, about a minute. Peak ~3 GB RAM; 8 GB phones recommended',
    '約 4 GB ダウンロード。512×512 を4ステップで約1分。ピーク約 3 GB メモリ、8 GB 以上の端末推奨',
    '약 4 GB 다운로드. 512×512 4스텝 약 1분. 피크 약 3 GB 메모리, 8 GB 이상 권장',
    'ดาวน์โหลดราว 4 GB สร้าง 512×512 4 สเต็ปราวหนึ่งนาที ใช้ RAM สูงสุดราว 3 GB แนะนำ 8 GB ขึ้นไป',
    'Tải ~4 GB. 512×512, 4 bước, khoảng một phút. Đỉnh ~3 GB RAM; nên máy 8 GB',
    'Unduh ~4 GB. 512×512, 4 langkah, sekitar semenit. Puncak ~3 GB RAM; disarankan 8 GB',
  ],
  note_ppocr: [
    '下載約 21 MB。印刷的中文、英文、日文最準，比內建辨識慢一些',
    '下载约 21 MB。印刷的中文、英文、日文最准，比内置识别慢一些',
    '~21 MB download. Most accurate on printed Chinese, English and Japanese; a bit slower than the built-in one',
    '約 21 MB ダウンロード。印刷された中国語・英語・日本語に最も正確。内蔵より少し遅い',
    '약 21 MB 다운로드. 인쇄된 중국어·영어·일본어에 가장 정확. 내장보다 조금 느림',
    'ดาวน์โหลดราว 21 MB แม่นที่สุดกับตัวพิมพ์จีน อังกฤษ ญี่ปุ่น ช้ากว่าตัวในเครื่องเล็กน้อย',
    'Tải ~21 MB. Chính xác nhất với chữ in Trung, Anh, Nhật; chậm hơn bản có sẵn một chút',
    'Unduh ~21 MB. Paling akurat untuk cetakan Mandarin, Inggris, Jepang; sedikit lebih lambat',
  ],
  note_zimage: ['6B 生圖，下載約 9.5 GB，中文文字較強，8 GB 機型可跑', '6B 生图，下载约 9.5 GB，中文文字较强，8 GB 机型可跑', '6B image model, ~9.5 GB download, stronger Chinese text; needs 8 GB', '6B 画像生成。約 9.5 GB、中国語の文字が得意。8 GB 端末で動作', '6B 이미지 생성. 약 9.5 GB, 중국어 글자 강점. 8 GB 기기 가능', 'โมเดลสร้างรูป 6B ดาวน์โหลดราว 9.5 GB ตัวอักษรจีนดีกว่า ต้องเครื่อง 8 GB', 'Mô hình ảnh 6B, tải ~9.5 GB, chữ Trung tốt hơn; máy 8 GB', 'Model gambar 6B, unduh ~9.5 GB, teks Mandarin lebih baik; butuh 8 GB'],
  note_ltx: ['影片生成，只支援驍龍 8 Gen 2 以上／天璣 9300 以上等機型', '视频生成，仅支持骁龙 8 Gen 2 以上／天玑 9300 以上等机型', 'Video generation; Snapdragon 8 Gen 2+ / Dimensity 9300+ only', '動画生成。Snapdragon 8 Gen 2 以降／Dimensity 9300 以降のみ', '동영상 생성. 스냅드래곤 8 Gen 2 이상/디멘시티 9300 이상만', 'สร้างวิดีโอ รองรับ Snapdragon 8 Gen 2 ขึ้นไป/ Dimensity 9300 ขึ้นไป', 'Tạo video; chỉ Snapdragon 8 Gen 2+ / Dimensity 9300+', 'Pembuatan video; hanya Snapdragon 8 Gen 2+ / Dimensity 9300+'],

  // 設定頁
  keys_title: ['模型與金鑰', '模型与密钥', 'Models & keys', 'モデルとキー', '모델과 키', 'โมเดลและคีย์', 'Mô hình & khóa', 'Model & kunci'],
  keys_body: [
    '要接幾組由你決定。金鑰只存在這台手機，不會上傳到任何伺服器。圓桌會議要至少三組才能開。',
    '要接几组由你决定。密钥只存在这台手机，不会上传到任何服务器。圆桌讨论至少要三组才能开。',
    'Add as many as you like. Keys stay on this phone and are never uploaded. The roundtable needs at least three.',
    'いくつでも追加できます。キーは端末内のみ、アップロードしません。円卓は3つ以上必要です。',
    '원하는 만큼 추가하세요. 키는 이 휴대폰에만 저장되며 업로드되지 않습니다. 원탁은 3개 이상 필요합니다.',
    'เพิ่มได้ตามต้องการ คีย์เก็บในเครื่องเท่านั้น ไม่มีการอัปโหลด โต๊ะกลมต้องมีอย่างน้อย 3 ชุด',
    'Thêm bao nhiêu tùy bạn. Khóa chỉ lưu trên máy, không tải lên. Bàn tròn cần ít nhất ba.',
    'Tambah sebanyak yang Anda mau. Kunci hanya di ponsel ini, tidak diunggah. Meja bundar butuh minimal tiga.',
  ],
  unnamed: ['未命名', '未命名', 'Untitled', '名称未設定', '이름 없음', 'ไม่มีชื่อ', 'Chưa đặt tên', 'Tanpa nama'],
  no_model: ['尚未填模型', '尚未填模型', 'no model yet', 'モデル未設定', '모델 미입력', 'ยังไม่ใส่โมเดล', 'chưa có mô hình', 'model belum diisi'],
  key_filled: ['金鑰已填', '密钥已填', 'key set', 'キー設定済み', '키 입력됨', 'ใส่คีย์แล้ว', 'đã có khóa', 'kunci terisi'],
  key_empty: ['尚未填金鑰', '尚未填密钥', 'no key yet', 'キー未設定', '키 미입력', 'ยังไม่ใส่คีย์', 'chưa có khóa', 'kunci belum diisi'],
  settings_btn: ['設定', '设置', 'Settings', '設定', '설정', 'ตั้งค่า', 'Cài đặt', 'Setelan'],
  group_name: ['這組叫什麼', '这组叫什么', 'Name this entry', 'この項目の名前', '이 항목 이름', 'ตั้งชื่อชุดนี้', 'Đặt tên mục này', 'Nama entri ini'],
  provider: ['服務商', '服务商', 'Provider', 'プロバイダー', '제공자', 'ผู้ให้บริการ', 'Nhà cung cấp', 'Penyedia'],
  model_name: ['模型名稱', '模型名称', 'Model name', 'モデル名', '모델 이름', 'ชื่อโมเดล', 'Tên mô hình', 'Nama model'],
  endpoint: ['端點位址', '端点地址', 'Endpoint', 'エンドポイント', '엔드포인트', 'ปลายทาง API', 'Endpoint', 'Endpoint'],
  api_key: ['金鑰', '密钥', 'API key', 'APIキー', 'API 키', 'คีย์ API', 'Khóa API', 'Kunci API'],
  paste_key: ['貼上 API Key', '粘贴 API Key', 'Paste API key', 'API キーを貼り付け', 'API 키 붙여넣기', 'วาง API Key', 'Dán API Key', 'Tempel API Key'],
  vision_capable: ['這個模型能看圖', '这个模型能看图', 'This model can see images', 'このモデルは画像を理解できる', '이 모델은 이미지를 볼 수 있음', 'โมเดลนี้ดูรูปได้', 'Mô hình này xem được ảnh', 'Model ini bisa melihat gambar'],
  test_btn: ['測試這組', '测试这组', 'Test this key', 'このキーをテスト', '이 키 테스트', 'ทดสอบคีย์นี้', 'Kiểm tra khóa này', 'Uji kunci ini'],
  testing: ['測試中…', '测试中…', 'Testing…', 'テスト中…', '테스트 중…', 'กำลังทดสอบ…', 'Đang kiểm tra…', 'Menguji…'],
  delete_group: ['刪除這組', '删除这组', 'Delete this entry', 'この項目を削除', '이 항목 삭제', 'ลบชุดนี้', 'Xóa mục này', 'Hapus entri ini'],
  test_ok: ['通：{r}', '通：{r}', 'OK: {r}', 'OK：{r}', '정상: {r}', 'ผ่าน: {r}', 'OK: {r}', 'OK: {r}'],
  test_fail: ['失敗：{r}', '失败：{r}', 'Failed: {r}', '失敗：{r}', '실패: {r}', 'ล้มเหลว: {r}', 'Thất bại: {r}', 'Gagal: {r}'],
  add_group: ['新增一組', '新增一组', 'Add an entry', '追加', '추가', 'เพิ่มชุดใหม่', 'Thêm mục', 'Tambah entri'],
  add_hint: [
    'Claude、Grok、DeepSeek 要用官方端點；想一把金鑰打通全部就用 OpenRouter。',
    'Claude、Grok、DeepSeek 要用官方端点；想用一把密钥打通全部就用 OpenRouter。',
    'Claude, Grok and DeepSeek need their official endpoints; for one key everywhere use OpenRouter.',
    'Claude・Grok・DeepSeek は公式エンドポイントが必要。1つのキーで全部使うなら OpenRouter。',
    'Claude, Grok, DeepSeek는 공식 엔드포인트가 필요합니다. 하나의 키로 전부 쓰려면 OpenRouter.',
    'Claude, Grok, DeepSeek ต้องใช้ endpoint ทางการ อยากใช้คีย์เดียวทุกที่ให้ OpenRouter',
    'Claude, Grok, DeepSeek cần endpoint chính thức; muốn một khóa dùng mọi nơi thì OpenRouter.',
    'Claude, Grok, DeepSeek butuh endpoint resmi; ingin satu kunci untuk semua pakai OpenRouter.',
  ],
  brain_title: ['自動挑模型（優先順序）', '自动选模型（优先级）', 'Auto model order', 'モデル自動選択（優先順）', '모델 자동 선택(우선순위)', 'ลำดับเลือกโมเดลอัตโนมัติ', 'Thứ tự tự chọn mô hình', 'Urutan pilih model otomatis'],
  brain_body: [
    '對談選「自動」時，照這個順序挑第一個能用的。沒網路一律走地端大腦，不受順序影響。',
    '对话选「自动」时，按这个顺序选第一个能用的。没网络一律走本地大脑，不受顺序影响。',
    'With “Auto”, the first usable entry in this order wins. Offline always goes on-device regardless.',
    '「自動」では上から順に使えるものを選びます。オフライン時は順番に関係なくオンデバイスです。',
    '“자동”이면 이 순서에서 처음 쓸 수 있는 것을 고릅니다. 오프라인은 순서와 무관하게 온디바이스.',
    'เมื่อเลือก “อัตโนมัติ” จะใช้ตัวแรกที่ใช้ได้ตามลำดับนี้ ออฟไลน์ใช้สมองในเครื่องเสมอ',
    'Với “Tự động”, dùng mục đầu tiên khả dụng theo thứ tự này. Offline luôn chạy trên máy.',
    'Dengan “Otomatis”, entri pertama yang bisa dipakai menang. Offline selalu di perangkat.',
  ],
  only_local: ['目前只有地端大腦，填一組雲端金鑰就會多一個選項。', '目前只有本地大脑，填一组云端密钥就会多一个选项。', 'Only the on-device brain so far; add a cloud key for more.', '今はオンデバイスのみ。クラウドキーを追加すると増えます。', '지금은 온디바이스뿐입니다. 클라우드 키를 추가하면 늘어납니다.', 'ตอนนี้มีแค่สมองในเครื่อง ใส่คีย์คลาวด์จะเพิ่มตัวเลือก', 'Hiện chỉ có bộ não trên máy; thêm khóa cloud để có lựa chọn.', 'Saat ini hanya otak lokal; tambah kunci cloud untuk pilihan lain.'],
  img_fallback: ['雲端模型不能看圖時，交給地端大腦看', '云端模型不能看图时，交给本地大脑看', 'If the cloud model cannot see images, let the on-device brain look', 'クラウドが画像を見られないときはオンデバイスに任せる', '클라우드가 이미지를 못 보면 온디바이스가 봄', 'ถ้าโมเดลคลาวด์ดูรูปไม่ได้ ให้สมองในเครื่องดู', 'Nếu mô hình cloud không xem được ảnh, để bộ não trên máy xem', 'Jika model cloud tak bisa lihat gambar, otak lokal yang melihat'],
  img_fallback_off: ['關掉的話，選到不會看圖的模型時會直接跟你說，不會自己換。', '关掉的话，选到不会看图的模型时会直接告诉你，不会自行切换。', 'Turned off, it tells you the model cannot see images instead of switching.', 'オフにすると、画像を見られないモデルを選んだとき自動で切り替えません。', '끄면 이미지를 못 보는 모델일 때 자동 전환하지 않고 알려 줍니다.', 'ถ้าปิด จะบอกว่าโมเดลดูรูปไม่ได้ ไม่สลับให้เอง', 'Tắt thì nó báo mô hình không xem được ảnh, không tự đổi.', 'Jika dimatikan, ia memberi tahu alih-alih beralih sendiri.'],
  tools_title: ['工具設定', '工具设置', 'Tool settings', 'ツール設定', '도구 설정', 'ตั้งค่าเครื่องมือ', 'Cài đặt công cụ', 'Setelan alat'],
  img_source: ['生圖用哪一條', '生图用哪一条', 'Image generation route', '画像生成の経路', '이미지 생성 경로', 'ช่องทางสร้างรูป', 'Đường tạo ảnh', 'Jalur pembuatan gambar'],
  img_auto: ['自動：有 Agnes／Gemini 金鑰就用，沒有就用免費服務', '自动：有 Agnes／Gemini 密钥就用，没有就用免费服务', 'Auto: use Agnes/Gemini keys if present, else the free service', '自動：Agnes／Gemini キーがあれば使用、なければ無料サービス', '자동: Agnes/Gemini 키가 있으면 사용, 없으면 무료 서비스', 'อัตโนมัติ: ใช้คีย์ Agnes/Gemini ถ้ามี ไม่มีก็ใช้บริการฟรี', 'Tự động: dùng khóa Agnes/Gemini nếu có, không thì dịch vụ miễn phí', 'Otomatis: pakai kunci Agnes/Gemini bila ada, jika tidak layanan gratis'],
  img_key: ['一定用我的金鑰（沒填就報錯，不會偷偷降級）', '一定用我的密钥（没填就报错，不会偷偷降级）', 'Always use my key (error if missing, no silent fallback)', '必ず自分のキーを使う（未設定ならエラー、勝手に切り替えない）', '항상 내 키 사용(없으면 오류, 임의 전환 없음)', 'ใช้คีย์ของฉันเสมอ (ไม่มีก็แจ้ง error ไม่ลดระดับเงียบ ๆ)', 'Luôn dùng khóa của tôi (thiếu thì báo lỗi, không tự hạ cấp)', 'Selalu pakai kunci saya (error jika kosong, tanpa fallback diam-diam)'],
  img_free: ['一定用免費服務（Pollinations，免金鑰，慢一點）', '一定用免费服务（Pollinations，免密钥，慢一点）', 'Always the free service (Pollinations, no key, slower)', '必ず無料サービス（Pollinations、キー不要、やや遅い）', '항상 무료 서비스(Pollinations, 키 불필요, 느림)', 'ใช้บริการฟรีเสมอ (Pollinations ไม่ต้องใช้คีย์ ช้าหน่อย)', 'Luôn dùng dịch vụ miễn phí (Pollinations, không cần khóa, chậm hơn)', 'Selalu layanan gratis (Pollinations, tanpa kunci, lebih lambat)'],
  img_key_pick: ['用哪一組金鑰生圖', '用哪一组密钥生图', 'Which key generates images', 'どのキーで画像生成するか', '어느 키로 이미지를 생성할지', 'ใช้คีย์ไหนสร้างรูป', 'Dùng khóa nào để tạo ảnh', 'Kunci mana untuk membuat gambar'],
  img_key_auto: ['（自動選第一組有金鑰的）', '（自动选第一组有密钥的）', '(first entry with a key)', '（キーのある最初の項目）', '(키가 있는 첫 항목)', '(ใช้ชุดแรกที่มีคีย์)', '(mục đầu tiên có khóa)', '(entri pertama yang punya kunci)'],
  img_key_note: [
    '金鑰那條走 OpenAI 相容的 /images/generations；Gemini 請填支援生圖的模型。',
    '密钥那条走 OpenAI 兼容的 /images/generations；Gemini 请填支持生图的模型。',
    'Key routes use OpenAI-compatible /images/generations; for Gemini pick an image-capable model.',
    'キー経路は OpenAI 互換の /images/generations。Gemini は画像生成対応モデルを指定してください。',
    '키 경로는 OpenAI 호환 /images/generations. Gemini는 이미지 생성 가능 모델을 지정하세요.',
    'เส้นทางคีย์ใช้ /images/generations แบบ OpenAI สำหรับ Gemini เลือกโมเดลที่สร้างรูปได้',
    'Đường khóa dùng /images/generations tương thích OpenAI; Gemini chọn mô hình tạo ảnh được.',
    'Jalur kunci memakai /images/generations kompatibel OpenAI; Gemini pilih model pembuat gambar.',
  ],
  search_source: ['搜尋（查網路與搜圖）用哪一條', '搜索（查网络与搜图）用哪一条', 'Search route (web & images)', '検索（ウェブ・画像）の経路', '검색(웹·이미지) 경로', 'ช่องทางค้นหา (เว็บและรูป)', 'Đường tìm kiếm (web & ảnh)', 'Jalur pencarian (web & gambar)'],
  search_free: ['免費（DuckDuckGo 摘要 ＋ Wikipedia ＋ Openverse）', '免费（DuckDuckGo 摘要 ＋ Wikipedia ＋ Openverse）', 'Free (DuckDuckGo + Wikipedia + Openverse)', '無料（DuckDuckGo＋Wikipedia＋Openverse）', '무료(DuckDuckGo + Wikipedia + Openverse)', 'ฟรี (DuckDuckGo + Wikipedia + Openverse)', 'Miễn phí (DuckDuckGo + Wikipedia + Openverse)', 'Gratis (DuckDuckGo + Wikipedia + Openverse)'],
  search_google: ['Google 自訂搜尋（要金鑰與 CX）', 'Google 自定义搜索（要密钥与 CX）', 'Google Custom Search (key + CX)', 'Google カスタム検索（キーと CX）', 'Google 맞춤 검색(키와 CX)', 'Google Custom Search (คีย์และ CX)', 'Google Custom Search (khóa và CX)', 'Google Custom Search (kunci & CX)'],
  search_cx: ['搜尋引擎 CX', '搜索引擎 CX', 'Search engine CX', '検索エンジン CX', '검색엔진 CX', 'Search engine CX', 'Search engine CX', 'Search engine CX'],
  chat_settings: ['對話設定', '对话设置', 'Chat settings', 'チャット設定', '채팅 설정', 'ตั้งค่าแชท', 'Cài đặt hội thoại', 'Setelan obrolan'],
  autoweb: ['每次送出都先查網路', '每次发送都先查网络', 'Look up the web before every send', '送信前に毎回ウェブ検索', '보낼 때마다 웹 검색', 'ค้นเว็บก่อนส่งทุกครั้ง', 'Tra web trước mỗi lần gửi', 'Telusuri web setiap kirim'],
  autoroute: ['對談裡自動判斷要用哪個能力', '对话里自动判断要用哪个能力', 'Auto-pick the right capability in chat', 'チャットで能力を自動判定', '채팅에서 능력 자동 판단', 'เลือกความสามารถอัตโนมัติในแชท', 'Tự chọn khả năng trong hội thoại', 'Otomatis pilih kemampuan di obrolan'],
  autoroute_off: [
    '關掉之後，只有打 /去背、/翻譯 這種指令才會叫地端工具，其他一律交給大腦。',
    '关掉之后，只有输入 /去背、/翻译 这类指令才会调用本地工具，其他一律交给大脑。',
    'Turned off, only slash commands like /removebg or /translate call local tools; everything else goes to the brain.',
    'オフにすると /背景除去 や /翻訳 のようなコマンドだけがオンデバイスを呼びます。',
    '끄면 /배경제거, /번역 같은 명령만 온디바이스를 호출합니다.',
    'ถ้าปิด เฉพาะคำสั่งอย่าง /ลบพื้นหลัง หรือ /แปล จะเรียกเครื่องมือในเครื่อง',
    'Tắt thì chỉ lệnh như /xoanền hay /dịch mới gọi công cụ trên máy.',
    'Jika dimatikan, hanya perintah seperti /hapuslatar atau /terjemah yang memanggil alat lokal.',
  ],
  prefer_local: ['看圖、去背這類工作先試地端模型', '看图、去背这类工作先试本地模型', 'Try on-device first for images and background removal', '画像系はまずオンデバイスを試す', '이미지 계열은 온디바이스 먼저 시도', 'งานรูปภาพลองในเครื่องก่อน', 'Việc ảnh thử máy trước', 'Untuk gambar, coba lokal dulu'],
  sysprompt: ['系統提示（每次對話都會帶上）', '系统提示（每次对话都会带上）', 'System prompt (sent with every turn)', 'システムプロンプト（毎回送信）', '시스템 프롬프트(매번 포함)', 'พรอมป์ระบบ (ส่งทุกครั้ง)', 'Lời nhắc hệ thống (gửi mỗi lượt)', 'Prompt sistem (tiap giliran)'],
  sysprompt_ph: ['例：回答一律用條列，先給結論再說明。', '例：回答一律用条列，先给结论再说明。', 'e.g. Answer in bullet points, conclusion first.', '例：箇条書きで、結論から。', '예: 불릿으로, 결론부터.', 'เช่น: ตอบเป็นข้อ ๆ เอาข้อสรุปก่อน', 'VD: Trả lời dạng gạch đầu dòng, kết luận trước.', 'Mis.: Jawab dengan poin, kesimpulan dulu.'],
  app_version: ['App 版本', 'App 版本', 'App version', 'アプリ版', '앱 버전', 'เวอร์ชันแอป', 'Phiên bản ứng dụng', 'Versi aplikasi'],
  current_version: ['目前版本：{v}', '当前版本：{v}', 'Current: {v}', '現在：{v}', '현재: {v}', 'ปัจจุบัน: {v}', 'Hiện tại: {v}', 'Saat ini: {v}'],
  is_latest: ['（已是最新版）', '（已是最新版）', ' (up to date)', '（最新です）', '(최신)', ' (ล่าสุด)', ' (mới nhất)', ' (terbaru)'],
  check_update: ['檢查更新', '检查更新', 'Check for updates', '更新を確認', '업데이트 확인', 'ตรวจอัปเดต', 'Kiểm tra cập nhật', 'Periksa pembaruan'],
  web_preview: ['網頁預覽', '网页预览', 'web preview', 'ウェブプレビュー', '웹 미리보기', 'พรีวิวเว็บ', 'bản xem trước web', 'pratinjau web'],
  download_version: ['下載新版本 {v}', '下载新版本 {v}', 'Download {v}', '{v} をダウンロード', '{v} 다운로드', 'ดาวน์โหลด {v}', 'Tải {v}', 'Unduh {v}'],
  key_security: ['關於金鑰安全', '关于密钥安全', 'About key security', 'キーの安全性', '키 보안', 'ความปลอดภัยของคีย์', 'Bảo mật khóa', 'Keamanan kunci'],
  key_security_body: [
    '目前存在 App 的私有設定區；之後的版本會改存系統安全儲存（Android Keystore／iOS Keychain）。',
    '目前存在 App 的私有设置区；之后的版本会改存系统安全存储（Android Keystore／iOS Keychain）。',
    'Keys live in the app’s private preferences; a later version will move them to secure storage (Android Keystore / iOS Keychain).',
    '現在はアプリの専用設定領域に保存。今後は OS の安全な保存領域（Android Keystore／iOS Keychain）に移します。',
    '현재는 앱 전용 설정 영역에 저장됩니다. 이후 버전에서 안전한 저장소(Android Keystore/iOS Keychain)로 옮깁니다.',
    'ตอนนี้เก็บในพื้นที่ตั้งค่าส่วนตัวของแอป เวอร์ชันหน้าจะย้ายไปที่เก็บปลอดภัยของระบบ',
    'Hiện lưu trong vùng riêng của ứng dụng; bản sau sẽ chuyển sang kho bảo mật hệ thống.',
    'Saat ini di preferensi privat aplikasi; versi berikutnya pindah ke penyimpanan aman sistem.',
  ],
  language: ['語言', '语言', 'Language', '言語', '언어', 'ภาษา', 'Ngôn ngữ', 'Bahasa'],
  language_note: [
    '介面與 AI 回覆都用這個語言；模型名稱與專有名詞不翻譯。',
    '界面与 AI 回复都用这个语言；模型名称与专有名词不翻译。',
    'The interface and AI replies use this language. Model names and proper nouns stay as-is.',
    'UI と AI の返答はこの言語になります。モデル名などの固有名詞は翻訳しません。',
    '인터페이스와 AI 답변에 이 언어를 씁니다. 모델 이름 같은 고유명사는 번역하지 않습니다.',
    'หน้าจอและคำตอบ AI ใช้ภาษานี้ ชื่อโมเดลและคำเฉพาะไม่แปล',
    'Giao diện và trả lời của AI dùng ngôn ngữ này. Tên mô hình giữ nguyên.',
    'Antarmuka dan balasan AI memakai bahasa ini. Nama model tidak diterjemahkan.',
  ],

  // 新手引導
  ob_step: ['第 {i} / {n} 步', '第 {i} / {n} 步', 'Step {i} of {n}', 'ステップ {i} / {n}', '{i} / {n} 단계', 'ขั้นที่ {i} / {n}', 'Bước {i} / {n}', 'Langkah {i} dari {n}'],
  ob_prev: ['上一步', '上一步', 'Back', '戻る', '이전', 'ก่อนหน้า', 'Quay lại', 'Kembali'],
  ob_skip: ['跳過', '跳过', 'Skip', 'スキップ', '건너뛰기', 'ข้าม', 'Bỏ qua', 'Lewati'],
  ob_next: ['下一步', '下一步', 'Next', '次へ', '다음', 'ถัดไป', 'Tiếp', 'Lanjut'],
  ob_start: ['開始用', '开始使用', 'Start', 'はじめる', '시작하기', 'เริ่มใช้', 'Bắt đầu', 'Mulai'],
  ob_welcome_title: ['歡迎使用 AI智能公司', '欢迎使用 AI智能公司', 'Welcome to AI智能公司', 'AI智能公司へようこそ', 'AI智能公司에 오신 것을 환영합니다', 'ยินดีต้อนรับสู่ AI智能公司', 'Chào mừng đến AI智能公司', 'Selamat datang di AI智能公司'],
  ob_welcome_body: [
    '這支 App 把五件事放在一起：對談（問任何問題）、圓桌（多角色一起討論）、地端模型（在手機上跑 AI）、瀏覽器（直接用 ChatGPT 與 Gemini 的網頁版）、設定（金鑰與偏好）。先花一分鐘把下面三件事看一眼，之後隨時可以在「設定」裡改。',
    '这个 App 把五件事放在一起：对话（问任何问题）、圆桌（多角色一起讨论）、本地模型（在手机上跑 AI）、浏览器（直接用 ChatGPT 与 Gemini 的网页版）、设置（密钥与偏好）。先花一分钟看完下面三件事，之后随时可以在「设置」里改。',
    'Five things in one app: Chat (ask anything), Roundtable (several perspectives at once), On-device (AI running on the phone), Browser (web ChatGPT & Gemini), and Settings (keys and preferences). Take a minute on the next few screens; you can change everything later.',
    '5つを1つに：チャット、円卓、オンデバイス、ブラウザ（ChatGPT・Gemini のウェブ版）、設定。次の3画面を1分で確認してください。後から変更できます。',
    '다섯 가지를 한 앱에: 채팅, 원탁, 온디바이스, 브라우저(ChatGPT·Gemini 웹), 설정. 다음 세 화면을 1분간 보세요. 나중에 바꿀 수 있습니다.',
    'ห้าอย่างในแอปเดียว: แชท โต๊ะกลม โมเดลในเครื่อง เบราว์เซอร์ (ChatGPT & Gemini เว็บ) และตั้งค่า ใช้เวลาหนึ่งนาทีกับสามหน้าถัดไป แก้ทีหลังได้',
    'Năm thứ trong một ứng dụng: Trò chuyện, Bàn tròn, Mô hình máy, Trình duyệt (ChatGPT & Gemini bản web), Cài đặt. Dành một phút cho ba màn hình tiếp theo.',
    'Lima hal dalam satu aplikasi: Obrolan, Meja bundar, Model lokal, Peramban (ChatGPT & Gemini versi web), Pengaturan. Luangkan semenit untuk tiga layar berikut.',
  ],
  ob_device_title: ['要不要讓它在手機上自己跑', '要不要让它在手机上自己跑', 'Run AI on the phone?', 'スマホ上で動かしますか？', '휴대폰에서 직접 돌릴까요?', 'ให้ทำงานบนมือถือเองไหม?', 'Chạy AI ngay trên máy?', 'Jalankan AI di ponsel?'],
  ob_device_body: [
    '地端模型是選配：去背、認圖、即時聽翻譯下載好就能用，不連網也行、不扣點數。想要完全離線的對談，再下載離線大腦（Gemma 4 E2B，2.4 GB，建議 8 GB 以上的手機）。這些模型不會跟著安裝檔一起下載，你可以只挑用得到的，之後也能一鍵全部清除。',
    '本地模型是选配：去背、认图、即时听译下载好就能用，不联网也行、不扣点数。想要完全离线的对话，再下载离线大脑（Gemma 4 E2B，2.4 GB，建议 8 GB 以上手机）。这些模型不会随安装档下载，可只挑用得到的，之后也能一键清空。',
    'On-device models are optional: background removal, image recognition and live translation work once downloaded — offline and free of credits. For fully offline chat, add the offline brain (Gemma 4 E2B, 2.4 GB, 8 GB phones recommended). They never ship with the installer, and you can wipe them in one tap.',
    'オンデバイスは任意です。背景除去・画像認識・聞き取り翻訳は取得後オフラインで無料で使えます。完全オフラインの対話にはオフライン頭脳（Gemma 4 E2B、2.4 GB、8 GB 以上の端末推奨）を追加してください。インストーラには含まれず、一括削除もできます。',
    '온디바이스는 선택입니다. 배경 제거, 이미지 인식, 실시간 번역은 받으면 오프라인에서 무료로 됩니다. 완전 오프라인 대화는 오프라인 두뇌(Gemma 4 E2B, 2.4 GB, 8 GB 이상 권장)를 받으세요. 설치 파일에 포함되지 않으며 한 번에 지울 수 있습니다.',
    'โมเดลในเครื่องเป็นตัวเลือก: ลบพื้นหลัง รู้จำรูป แปลสด ใช้ได้หลังดาวน์โหลด ออฟไลน์และไม่หักเครดิต อยากคุยออฟไลน์เต็มรูปแบบดาวน์โหลดสมองออฟไลน์ (Gemma 4 E2B, 2.4 GB, แนะนำ 8 GB) ไม่มาพร้อมตัวติดตั้ง และลบทั้งหมดได้ในคลิกเดียว',
    'Mô hình trên máy là tùy chọn: xóa nền, nhận ảnh, dịch trực tiếp dùng được sau khi tải — offline và không tốn credit. Muốn trò chuyện offline hoàn toàn, tải bộ não offline (Gemma 4 E2B, 2.4 GB, nên máy 8 GB). Chúng không đi kèm bộ cài và có thể xóa một lần.',
    'Model lokal bersifat opsional: hapus latar, mengenali gambar, terjemahan langsung berjalan setelah diunduh — offline dan tanpa kredit. Untuk obrolan sepenuhnya offline, unduh otak offline (Gemma 4 E2B, 2.4 GB, disarankan 8 GB). Tidak ikut pemasang dan bisa dihapus sekaligus.',
  ],
  ob_device_action: ['去挑模型', '去挑模型', 'Choose models', 'モデルを選ぶ', '모델 고르기', 'เลือกโมเดล', 'Chọn mô hình', 'Pilih model'],
  ob_key_title: ['金鑰與費用', '密钥与费用', 'Keys and cost', 'キーと費用', '키와 비용', 'คีย์และค่าใช้จ่าย', 'Khóa và chi phí', 'Kunci dan biaya'],
  ob_key_body: [
    '對談預設走你自己的 AI 金鑰：到「設定」貼上 Agnes、Gemini、Groq 或 OpenAI 的金鑰就能用，費用算在你自己帳號。不想填金鑰也可以只用瀏覽器分頁，直接開 ChatGPT、Gemini 網頁版。地端模型是 99 元一次買斷，在「地端模型」分頁解鎖。',
    '对话默认走你自己的 AI 密钥：到「设置」粘贴 Agnes、Gemini、Groq 或 OpenAI 的密钥就能用，费用算在你自己账号。不想填密钥也可以只用浏览器分页，直接开 ChatGPT、Gemini 网页版。本地模型是 99 元一次买断，在「本地模型」分页解锁。',
    'Chat uses your own AI keys: paste an Agnes, Gemini, Groq or OpenAI key in Settings; billing stays on your own account. Prefer no keys? Use the Browser tab for web ChatGPT and Gemini. On-device models are a one-time NT$99 unlock in the On-device tab.',
    'チャットは自分の AI キーを使います。設定で Agnes・Gemini・Groq・OpenAI のキーを貼れば、料金はご自分のアカウントに付きます。キーなしならブラウザタブで ChatGPT・Gemini のウェブ版を使えます。オンデバイスは99元の買い切りです。',
    '채팅은 내 AI 키를 씁니다. 설정에서 Agnes, Gemini, Groq, OpenAI 키를 붙이면 요금은 내 계정으로 갑니다. 키 없이 쓰려면 브라우저 탭에서 ChatGPT·Gemini 웹을 여세요. 온디바이스는 99위안 1회 구매입니다.',
    'แชทใช้คีย์ AI ของคุณเอง วางคีย์ Agnes, Gemini, Groq หรือ OpenAI ในตั้งค่า ค่าใช้จ่ายคิดกับบัญชีคุณ ถ้าไม่อยากใส่คีย์ ใช้แท็บเบราว์เซอร์เปิด ChatGPT, Gemini เว็บได้ โมเดลในเครื่องจ่ายครั้งเดียว 99 บาท',
    'Trò chuyện dùng khóa AI của bạn: dán khóa Agnes, Gemini, Groq hoặc OpenAI trong Cài đặt; chi phí tính vào tài khoản của bạn. Không muốn dùng khóa thì mở ChatGPT, Gemini bản web ở tab Trình duyệt. Mô hình trên máy mua một lần 99 Đài tệ.',
    'Obrolan memakai kunci AI Anda: tempel kunci Agnes, Gemini, Groq atau OpenAI di Pengaturan; biaya ke akun Anda. Tanpa kunci, pakai tab Peramban untuk ChatGPT & Gemini web. Model lokal sekali bayar NT$99.',
  ],
  ob_key_action: ['去填金鑰', '去填密钥', 'Add a key', 'キーを設定', '키 입력하기', 'ใส่คีย์', 'Nhập khóa', 'Isi kunci'],

  // 圓桌
  rt_title: ['圓桌討論', '圆桌讨论', 'Roundtable', '円卓討論', '원탁 토론', 'โต๊ะกลม', 'Bàn tròn', 'Meja bundar'],
  rt_body: ['主席加三個角度：依據、風險、落地。每一輪各自講，最後由主席收斂成結論。', '主席加三个角度：依据、风险、落地。每一轮各自讲，最后由主席收敛成结论。', 'A chair plus three lenses — evidence, risk, execution. Each speaks, then the chair converges.', '司会＋3つの視点（根拠・リスク・実行）。各自が話し、最後に司会が結論をまとめます。', '의장과 세 관점(근거·위험·실행). 각자 말한 뒤 의장이 결론을 냅니다.', 'ประธานและสามมุมมอง: หลักฐาน ความเสี่ยง การลงมือ แต่ละคนพูด แล้วประธานสรุป', 'Chủ tọa và ba lăng kính: bằng chứng, rủi ro, thực thi. Mỗi bên nói, chủ tọa chốt.', 'Ketua dan tiga lensa: bukti, risiko, eksekusi. Masing-masing bicara, ketua menyimpulkan.'],
  rt_model: ['用哪一組模型', '用哪一组模型', 'Which model', 'どのモデルを使うか', '어느 모델을 쓸지', 'ใช้โมเดลไหน', 'Dùng mô hình nào', 'Model mana'],
  rt_topic: ['要討論什麼', '要讨论什么', 'What to discuss', '議題', '논의할 주제', 'หัวข้อที่จะคุย', 'Chủ đề bàn', 'Topik diskusi'],
  rt_topic_ph: ['例：我要不要把手上的 ETF 換成 00685L', '例：我要不要把手中的 ETF 换成 00685L', 'e.g. Should I switch my ETF to 00685L?', '例：保有 ETF を 00685L に替えるべきか', '예: 가진 ETF를 00685L로 바꿔야 할까?', 'เช่น: ควรสลับ ETF ที่ถือเป็น 00685L ไหม', 'VD: Có nên đổi ETF đang giữ sang 00685L?', 'Mis.: Haruskah ETF saya ganti ke 00685L?'],
  rt_start: ['開始討論', '开始讨论', 'Start', '討論を開始', '토론 시작', 'เริ่ม讨论', 'Bắt đầu', 'Mulai'],
  rt_running: ['討論中…', '讨论中…', 'Discussing…', '討論中…', '토론 중…', 'กำลัง讨论', 'Đang bàn…', 'Berdiskusi…'],
  rt_empty: ['還沒有討論紀錄。', '还没有讨论记录。', 'No discussion yet.', 'まだ記録がありません。', '아직 논의 기록이 없습니다.', 'ยังไม่มีบันทึก', 'Chưa có phiên bàn nào.', 'Belum ada diskusi.'],
  rt_need_key: ['先到「設定」加一組模型與金鑰。', '先到「设置」加一组模型与密钥。', 'Add a model and key in Settings first.', '先に設定でモデルとキーを追加してください。', '먼저 설정에서 모델과 키를 추가하세요.', 'เพิ่มโมเดลและคีย์ในตั้งค่าก่อน', 'Thêm mô hình và khóa trong Cài đặt trước.', 'Tambahkan model dan kunci di Pengaturan dulu.'],
  rt_fail: ['討論中斷', '讨论中断', 'Discussion interrupted', '討論が中断しました', '토론 중단', 'การ讨论หยุดกลางคัน', 'Phiên bàn bị gián đoạn', 'Diskusi terhenti'],
  lens_basis: ['依據', '依据', 'Evidence', '根拠', '근거', 'หลักฐาน', 'Bằng chứng', 'Bukti'],
  lens_risk: ['風險', '风险', 'Risk', 'リスク', '위험', 'ความเสี่ยง', 'Rủi ro', 'Risiko'],
  lens_action: ['落地', '落地', 'Execution', '実行', '실행', 'การลงมือ', 'Thực thi', 'Eksekusi'],
  chair: ['主席', '主席', 'Chair', '司会', '의장', 'ประธาน', 'Chủ tọa', 'Ketua'],

  // 瀏覽器分頁
  br_phone_only: ['三個網路 AI 是網頁版視窗，要裝到手機上才打得開。', '三个网络 AI 是网页版窗口，要装到手机上才打得开。', 'The three web AIs open in the app only.', '3つのウェブ AI はアプリでのみ開けます。', '세 웹 AI는 앱에서만 열립니다.', 'AI เว็บทั้งสามเปิดได้ในแอปเท่านั้น', 'Ba AI web chỉ mở trong ứng dụng.', 'Tiga AI web hanya terbuka di aplikasi.'],
  br_sent_all: ['三家都送出去了。', '三家都发出去了。', 'Sent to all three.', '3つとも送信しました。', '세 곳 모두 보냈습니다.', 'ส่งทั้งสามที่แล้ว', 'Đã gửi cả ba.', 'Terkirim ke ketiganya.'],
  br_sent_one: ['只送給 {n}。', '只发给 {n}。', 'Sent to {n} only.', '{n} にだけ送信しました。', '{n}에만 보냈습니다.', 'ส่งให้ {n} เท่านั้น', 'Chỉ gửi cho {n}.', 'Hanya ke {n}.'],
  br_send_fail: ['送不出去', '发不出去', 'Could not send', '送信できません', '보낼 수 없습니다', 'ส่งไม่ได้', 'Không gửi được', 'Gagal mengirim'],
  br_gen_need: ['先打一句你想生什麼畫面，再按生成圖片。', '先输入一句你想生成什么画面，再点生成图片。', 'Describe the image below, then tap generate.', 'どんな画像か下に入力してから生成を押してください。', '어떤 이미지인지 입력한 뒤 생성을 누르세요.', 'พิมพ์ว่าอยากได้ภาพแบบไหนแล้วกดสร้างรูป', 'Mô tả ảnh bên dưới rồi bấm tạo.', 'Jelaskan gambarnya lalu tekan buat.'],
  br_file_big: ['這個檔案 {s}MB，超過 8MB，請換小一點的。', '这个文件 {s}MB，超过 8MB，请换小一点的。', 'This file is {s} MB, over the 8 MB limit.', 'このファイルは {s}MB で 8MB を超えています。', '이 파일은 {s}MB로 8MB를 넘습니다.', 'ไฟล์นี้ {s}MB เกิน 8MB', 'Tệp này {s}MB, vượt 8MB.', 'Berkas ini {s}MB, melebihi 8MB.'],
  br_attached: ['已附上，發送只會給 {n}', '已附上，发送只会发给 {n}', 'Attached; it goes only to {n}', '添付しました。送信先は {n} のみ', '{n}에만 첨부해 보냅니다', 'แนบแล้ว ส่งให้ {n} เท่านั้น', 'Đã đính, chỉ gửi cho {n}', 'Terlampir; hanya ke {n}'],
  br_file_fail: ['讀不到這個檔案', '读取不到这个文件', 'Could not read this file', 'ファイルを読めません', '파일을 읽을 수 없습니다', 'อ่านไฟล์ไม่ได้', 'Không đọc được tệp', 'Gagal membaca berkas'],
  br_open_phone: ['要裝到手機上才打得開。', '要装到手机上才打得开。', 'Open this in the phone app.', 'スマホアプリで開いてください。', '휴대폰 앱에서 여세요.', 'เปิดในแอปมือถือ', 'Mở trong ứng dụng điện thoại.', 'Buka di aplikasi ponsel.'],
  br_open_fail: ['打不開這個網站', '打不开这个网站', 'Could not open the site', 'サイトを開けません', '사이트를 열 수 없습니다', 'เปิดเว็บไม่ได้', 'Không mở được trang', 'Gagal membuka situs'],
  br_history_phone: ['要裝到手機上才讀得到網站裡的對話。', '要装到手机上才读得到网站里的对话。', 'Conversations are readable in the phone app only.', 'サイト内の会話はアプリでのみ読めます。', '사이트 대화는 앱에서만 읽을 수 있습니다.', 'อ่านบทสนทนาในเว็บได้เฉพาะแอป', 'Chỉ đọc được hội thoại trong ứng dụng.', 'Percakapan hanya terbaca di aplikasi.'],
  br_switched: ['已切到「{n}」，可以直接在下面接著問。', '已切到「{n}」，可以直接在下面接着问。', 'Switched to “{n}”; keep asking below.', '「{n}」に切り替えました。下から続けて質問できます。', '“{n}”(으)로 전환했습니다. 아래에서 이어서 물어보세요.', 'สลับไป “{n}” แล้ว ถามต่อด้านล่างได้', 'Đã chuyển sang “{n}”; hỏi tiếp bên dưới.', 'Beralih ke “{n}”; lanjut bertanya di bawah.'],
  br_switch_fail: ['切不過去這段對話', '切不过去这段对话', 'Could not switch to that conversation', 'その会話に切り替えられません', '해당 대화로 전환할 수 없습니다', 'สลับไปบทสนทนานั้นไม่ได้', 'Không chuyển được hội thoại đó', 'Gagal beralih ke percakapan itu'],
  br_logout_done: ['三家的登入都清掉了，重新按「開啟」登入。', '三家的登录都清掉了，重新点「开启」登录。', 'Signed out of all three. Tap Open to sign in again.', '3つのログインを消しました。「開く」から再ログインしてください。', '세 곳 로그인을 지웠습니다. 열기를 눌러 다시 로그인하세요.', 'ออกจากระบบทั้งสามแล้ว กดเปิดเพื่อเข้าสู่ระบบใหม่', 'Đã đăng xuất cả ba. Bấm Mở để đăng nhập lại.', 'Keluar dari ketiganya. Tekan Buka untuk masuk lagi.'],
  br_clear_fail: ['清不掉', '清不掉', 'Could not clear', '消せません', '지울 수 없습니다', 'ล้างไม่ได้', 'Không xóa được', 'Gagal membersihkan'],
  br_save_start: ['開始存原尺寸了，好了會跳提示。', '开始存原尺寸了，好了会提示。', 'Saving the full-size image; we will notify you.', '原寸で保存を開始しました。完了時に通知します。', '원본 크기로 저장을 시작했습니다. 완료되면 알려 드립니다.', 'เริ่มบันทึกขนาดเต็มแล้ว จะแจ้งเมื่อเสร็จ', 'Đang lưu ảnh gốc; sẽ báo khi xong.', 'Menyimpan ukuran penuh; akan diberi tahu.'],
  br_no_orig: ['抓不到原圖', '抓不到原图', 'Could not fetch the original', '元画像を取得できません', '원본을 가져올 수 없습니다', 'ดึงต้นฉบับไม่ได้', 'Không lấy được ảnh gốc', 'Gagal mengambil asli'],
  br_not_done: ['沒有完成', '没有完成', 'Did not finish', '完了しませんでした', '완료되지 않음', 'ไม่สำเร็จ', 'Chưa xong', 'Tidak selesai'],
  br_typing: ['正在輸入…', '正在输入…', 'Typing…', '入力中…', '입력 중…', 'กำลังพิมพ์…', 'Đang nhập…', 'Mengetik…'],
  br_waiting: ['已送出，等 {n} 回答…', '已发出，等 {n} 回复…', 'Sent; waiting for {n}…', '送信済み。{n} の返答待ち…', '보냈습니다. {n} 응답 대기…', 'ส่งแล้ว กำลังรอ {n}…', 'Đã gửi; chờ {n}…', 'Terkirim; menunggu {n}…'],
  br_no_content: ['這次沒帶回內容。按右上「檢查」看它卡在哪一步。', '这次没带回内容。点右上「检查」看卡在哪一步。', 'Nothing came back. Tap Check at the top right to see where it stalled.', '何も返ってきませんでした。右上の「確認」でどこで止まったか見られます。', '아무것도 오지 않았습니다. 오른쪽 위 확인으로 어디서 멈췄는지 보세요.', 'ไม่มีอะไรกลับมา กดตรวจสอบมุมขวาบนเพื่อดูว่าติดขั้นไหน', 'Không có nội dung trả về. Bấm Kiểm tra ở góc phải để xem kẹt ở đâu.', 'Tidak ada isi kembali. Tekan Periksa di kanan atas.'],
  br_save_orig: ['⬇ 存原尺寸', '⬇ 存原尺寸', '⬇ Save original', '⬇ 原寸で保存', '⬇ 원본 저장', '⬇ บันทึกต้นฉบับ', '⬇ Lưu ảnh gốc', '⬇ Simpan asli'],
  br_open_chat: ['▣ 開啟對話', '▣ 打开对话', '▣ Open chat', '▣ 会話を開く', '▣ 대화 열기', '▣ เปิดแชท', '▣ Mở hội thoại', '▣ Buka obrolan'],
  br_open_self: ['▣ 開啟自己看', '▣ 打开自己看', '▣ Open it myself', '▣ 自分で開く', '▣ 직접 열기', '▣ เปิดดูเอง', '▣ Tự mở xem', '▣ Buka sendiri'],
  br_failed_one: ['這一家沒有完成', '这一家没有完成', 'This one did not finish', 'このサイトは完了しませんでした', '이 사이트는 완료되지 않았습니다', 'รายนี้ไม่สำเร็จ', 'Mục này chưa xong', 'Yang ini tidak selesai'],
  br_running_one: ['還有 {n} 則在等 {m} 回答。', '还有 {n} 条在等 {m} 回复。', '{n} still waiting for {m}.', '{n} 件が {m} の返答待ちです。', '{n}건이 {m} 응답을 기다립니다.', 'อีก {n} รายการรอ {m}', 'Còn {n} mục chờ {m}.', '{n} masih menunggu {m}.'],
  br_running_all: ['還有 {n} 家在跑，可以先切分頁看別家。', '还有 {n} 家在跑，可以先切标签看别家。', '{n} still running; switch tabs to check others.', '{n} 件が実行中です。タブを切り替えて他を確認できます。', '{n}개 실행 중입니다. 탭을 바꿔 다른 곳을 보세요.', 'อีก {n} ที่กำลังทำงาน สลับแท็บดูอื่นได้', 'Còn {n} đang chạy; chuyển tab xem chỗ khác.', '{n} masih berjalan; ganti tab untuk melihat lainnya.'],
  br_logged_in: ['已登入', '已登录', 'Signed in', 'ログイン済み', '로그인됨', 'เข้าสู่ระบบแล้ว', 'Đã đăng nhập', 'Sudah masuk'],
  br_not_logged: ['未登入或登入頁', '未登录或登录页', 'Not signed in', '未ログイン', '로그인 안 됨', 'ยังไม่เข้าสู่ระบบ', 'Chưa đăng nhập', 'Belum masuk'],
  br_loading: ['載入中', '加载中', 'loading', '読み込み中', '로딩 중', 'กำลังโหลด', 'đang tải', 'memuat'],
  br_login_hint: ['三家網站的登入狀態。顯示「未登入」就按「開啟」進去登入一次。', '三家网站的登录状态。显示「未登录」就点「开启」进去登录一次。', 'Sign-in status for all three. If it says not signed in, tap Open and sign in once.', '3つのログイン状態。未ログインなら「開く」から一度ログインしてください。', '세 곳 로그인 상태입니다. 로그인 안 됨이면 열기를 눌러 한 번 로그인하세요.', 'สถานะการเข้าสู่ระบบทั้งสาม ถ้ายังไม่เข้า ให้กดเปิดแล้วเข้าสู่ระบบครั้งหนึ่ง', 'Trạng thái đăng nhập ba trang. Nếu chưa, bấm Mở và đăng nhập một lần.', 'Status masuk ketiganya. Jika belum, tekan Buka dan masuk sekali.'],
  br_open: ['開啟', '打开', 'Open', '開く', '열기', 'เปิด', 'Mở', 'Buka'],
  br_reload: ['重新載入', '重新加载', 'Reload', '再読み込み', '새로고침', 'โหลดใหม่', 'Tải lại', 'Muat ulang'],
  br_logout: ['清除三家登入', '清除三家登录', 'Sign out of all three', '3つのログインを消す', '세 곳 로그아웃', 'ออกจากระบบทั้งสาม', 'Đăng xuất cả ba', 'Keluar dari ketiganya'],
  br_clear_page_confirm: ['要清掉這個頁面的紀錄嗎？三家網站裡的對話不會被刪。', '要清空这个页面的记录吗？三家网站里的对话不会被删除。', 'Clear this page’s history? Conversations inside the sites are untouched.', 'この画面の記録を消しますか？サイト内の会話は消えません。', '이 화면 기록을 지울까요? 사이트 대화는 그대로입니다.', 'ล้างประวัติหน้านี้ไหม? บทสนทนาในเว็บไม่ถูกลบ', 'Xóa lịch sử trang này? Hội thoại trong trang không bị xóa.', 'Hapus riwayat halaman ini? Obrolan di situs tidak terhapus.'],
  br_gen_image: ['生成圖片', '生成图片', 'Generate image', '画像生成', '이미지 생성', 'สร้างรูป', 'Tạo ảnh', 'Buat gambar'],
  br_gen_hint: ['先在下面打一句話，再按這裡；只交給 {n} 做', '先在下面输入一句话，再点这里；只交给 {n} 做', 'Type below first, then tap here; only {n} handles it', '下に文章を入力してから押してください。{n} のみが処理します', '아래에 문장을 입력한 뒤 누르세요. {n}만 처리합니다.', 'พิมพ์ด้านล่างก่อนแล้วกดที่นี่ ให้ {n} ทำเท่านั้น', 'Nhập bên dưới rồi bấm đây; chỉ {n} làm.', 'Ketik di bawah lalu tekan ini; hanya {n} yang memproses.'],
  br_attach: ['附加檔案', '附加文件', 'Attach file', 'ファイルを添付', '파일 첨부', 'แนบไฟล์', 'Đính tệp', 'Lampirkan berkas'],
  br_attach_hint: ['圖片、PDF、文件、影音都行，只送 {n}', '图片、PDF、文件、影音都行，只发给 {n}', 'Images, PDFs, docs, audio/video; goes only to {n}', '画像・PDF・文書・音声動画可。{n} にのみ送信', '이미지, PDF, 문서, 미디어 가능. {n}에만 전송', 'รูป PDF เอกสาร สื่อ ได้ ส่งให้ {n} เท่านั้น', 'Ảnh, PDF, tài liệu, media; chỉ gửi {n}', 'Gambar, PDF, dokumen, media; hanya ke {n}'],
  br_history: ['🕘 紀錄', '🕘 记录', '🕘 History', '🕘 履歴', '🕘 기록', '🕘 ประวัติ', '🕘 Lịch sử', '🕘 Riwayat'],
  br_open_site: ['▣ 開啟 {n}', '▣ 打开 {n}', '▣ Open {n}', '▣ {n} を開く', '▣ {n} 열기', '▣ เปิด {n}', '▣ Mở {n}', '▣ Buka {n}'],
  br_mode_single: ['單次發送', '单次发送', 'Single send', '1件ずつ送信', '한 곳씩 전송', 'ส่งทีละที่', 'Gửi một nơi', 'Kirim satu'],
  br_mode_all: ['全部發送', '全部发送', 'Send to all', '全部送信', '모두 전송', 'ส่งทั้งหมด', 'Gửi tất cả', 'Kirim semua'],
  br_more: ['更多功能', '更多功能', 'More actions', 'その他の機能', '더 보기', 'ตัวเลือกเพิ่ม', 'Thêm chức năng', 'Aksi lain'],
  br_ph_single: ['打一句話，送給 {n}', '输入一句话，发给 {n}', 'Type a message for {n}', '{n} へのメッセージ', '{n}에게 보낼 메시지', 'พิมพ์ข้อความถึง {n}', 'Nhập tin cho {n}', 'Ketik pesan untuk {n}'],
  br_ph_all: ['打一句話，一次送給三家…', '输入一句话，一次发给三家…', 'One message to all three…', '1つの文章を3つに送る…', '세 곳에 한 번에 보낼 메시지…', 'พิมพ์ครั้งเดียวส่งทั้งสาม…', 'Một tin cho cả ba…', 'Satu pesan ke ketiganya…'],
  br_sending: ['發送中…', '发送中…', 'Sending…', '送信中…', '보내는 중…', 'กำลังส่ง…', 'Đang gửi…', 'Mengirim…'],
  br_send: ['發送', '发送', 'Send', '送信', '보내기', 'ส่ง', 'Gửi', 'Kirim'],
  br_history_title: ['{n} 的對話紀錄', '{n} 的对话记录', '{n} conversations', '{n} の会話履歴', '{n} 대화 기록', 'ประวัติแชทของ {n}', 'Hội thoại của {n}', 'Obrolan {n}'],
  br_history_hint: ['點一段就切過去，接著送的話會留在那段對話裡。', '点一段就切过去，接着发送的话会留在那段对话里。', 'Tap one to switch; new messages continue in it.', '1つ選ぶと切り替わり、続きはその会話に入ります。', '하나를 누르면 전환되고, 이후 메시지는 그 대화에 남습니다.', 'กดหนึ่งรายการเพื่อสลับ ข้อความต่อไปจะอยู่ในนั้น', 'Chạm một mục để chuyển; tin tiếp theo ở đó.', 'Ketuk untuk beralih; pesan berikutnya di sana.'],
  br_reading: ['讀取中…', '读取中…', 'Reading…', '読み込み中…', '읽는 중…', 'กำลังอ่าน…', 'Đang đọc…', 'Membaca…'],
  br_history_empty: ['讀不到清單。按「開啟 {n}」自己點也可以。', '读取不到列表。点「打开 {n}」自己点也可以。', 'Could not read the list. Tap Open {n} and pick manually.', '一覧を読めません。「{n} を開く」から手動で選べます。', '목록을 읽을 수 없습니다. {n} 열기에서 직접 고르세요.', 'อ่านรายการไม่ได้ กดเปิด {n} เพื่อเลือกเอง', 'Không đọc được danh sách. Mở {n} để tự chọn.', 'Gagal membaca daftar. Buka {n} untuk memilih sendiri.'],

  // 能力標籤
  via_bg: ['地端 · 人像去背', '本地 · 人像去背', 'On-device · Background', 'オンデバイス · 背景除去', '온디바이스 · 배경 제거', 'ในเครื่อง · ลบพื้นหลัง', 'Máy · Xóa nền', 'Lokal · Hapus latar'],
  via_up: ['地端 · 圖片放大', '本地 · 图片放大', 'On-device · Upscale', 'オンデバイス · 拡大', '온디바이스 · 확대', 'ในเครื่อง · ขยายภาพ', 'Máy · Phóng to', 'Lokal · Perbesar'],
  via_translate: ['地端 · 離線翻譯', '本地 · 离线翻译', 'On-device · Translate', 'オンデバイス · 翻訳', '온디바이스 · 번역', 'ในเครื่อง · แปล', 'Máy · Dịch', 'Lokal · Terjemah'],
  via_listen: ['地端 · 即時聽譯', '本地 · 即时听译', 'On-device · Live translate', 'オンデバイス · 聞き取り翻訳', '온디바이스 · 실시간 번역', 'ในเครื่อง · แปลสด', 'Máy · Dịch trực tiếp', 'Lokal · Terjemah langsung'],
  via_dictate: ['地端 · 聽寫', '本地 · 听写', 'On-device · Dictation', 'オンデバイス · 音声入力', '온디바이스 · 받아쓰기', 'ในเครื่อง · ถอดเสียง', 'Máy · Gõ giọng nói', 'Lokal · Dikte'],
  via_genimage: ['生圖', '生图', 'Image', '画像生成', '이미지 생성', 'สร้างรูป', 'Tạo ảnh', 'Buat gambar'],
  via_localimage: ['本機生圖 · Bonsai 4B', '本地生图 · Bonsai 4B', 'On-device · Bonsai 4B', 'オンデバイス · Bonsai 4B', '온디바이스 · Bonsai 4B', 'ในเครื่อง · Bonsai 4B', 'Máy · Bonsai 4B', 'Lokal · Bonsai 4B'],
  via_web: ['網路搜尋', '网络搜索', 'Web search', 'ウェブ検索', '웹 검색', 'ค้นเว็บ', 'Tìm web', 'Pencarian web'],
  kit_web_off: ['現在沒有網路，查不到即時資料。', '现在没有网络，查不到即时数据。', 'No network, so no live data.', 'オフラインのため最新情報を取得できません。', '네트워크가 없어 실시간 자료를 못 가져옵니다.', 'ไม่มีเน็ต ดึงข้อมูลสดไม่ได้', 'Không có mạng, không lấy được dữ liệu mới.', 'Tanpa jaringan, data terkini tak tersedia.'],
  kit_no_query: ['沒有搜尋關鍵字。', '没有搜索关键词。', 'No search keyword.', '検索語がありません。', '검색어가 없습니다.', 'ไม่มีคำค้น', 'Chưa có từ khóa.', 'Tidak ada kata kunci.'],
  kit_no_result: ['「{q}」查不到結果，換個關鍵字試試。', '「{q}」查不到结果，换个关键词试试。', 'Nothing found for “{q}”. Try another keyword.', '「{q}」は見つかりません。別の語をお試しください。', '“{q}” 결과가 없습니다. 다른 검색어를 써 보세요.', 'ไม่พบ “{q}” ลองคำอื่น', 'Không tìm thấy “{q}”. Thử từ khóa khác.', '“{q}” tidak ditemukan. Coba kata lain.'],
  kit_no_prompt: ['沒有生圖的描述。', '没有生图的描述。', 'No image prompt.', '画像の説明がありません。', '이미지 설명이 없습니다.', 'ไม่มีคำอธิบายรูป', 'Chưa có mô tả ảnh.', 'Tidak ada deskripsi gambar.'],
  stage_read: ['讀取網頁內容…', '读取网页内容…', 'Reading pages…', 'ページを読み込み中…', '페이지 읽는 중…', 'กำลังอ่านหน้าเว็บ…', 'Đang đọc trang…', 'Membaca halaman…'],
  stage_run: ['執行能力…', '执行能力…', 'Running capability…', '能力を実行中…', '능력 실행 중…', 'กำลังทำงาน…', 'Đang chạy…', 'Menjalankan…'],
  no_brain:['找不到可以用的大腦，先到「設定」加一組金鑰，或下載離線大腦。', '找不到可用的大脑，先到「设置」加一组密钥，或下载离线大脑。', 'No usable brain. Add a key in Settings, or download the offline brain.', '使える頭脳がありません。設定でキーを追加するか、オフライン頭脳を取得してください。', '사용할 두뇌가 없습니다. 설정에서 키를 추가하거나 오프라인 두뇌를 받으세요.', 'ไม่มีสมองที่ใช้ได้ เพิ่มคีย์ในตั้งค่าหรือดาวน์โหลดสมองออฟไลน์', 'Không có bộ não dùng được. Thêm khóa trong Cài đặt hoặc tải bộ não offline.', 'Tidak ada otak yang bisa dipakai. Tambah kunci di Pengaturan atau unduh otak offline.'],
  local_web_note: ['地端大腦要裝到手機才能跑（網頁預覽沒有原生層）。裝好之後，沒網路也能在這裡直接對話。', '本地大脑要装到手机上才能跑（网页预览没有原生层）。装好后，没网络也能在这里直接对话。', 'The on-device brain needs the phone app (the web preview has no native layer). Once installed it chats offline here.', 'オンデバイス頭脳はアプリが必要です。インストール後はオフラインでもここで会話できます。', '온디바이스 두뇌는 앱이 필요합니다. 설치 후에는 오프라인에서도 여기서 대화할 수 있습니다.', 'สมองในเครื่องต้องใช้แอป หลังติดตั้งแล้วคุยออฟไลน์ได้ที่นี่', 'Bộ não trên máy cần ứng dụng. Sau khi cài, trò chuyện offline ngay tại đây.', 'Otak lokal butuh aplikasi. Setelah terpasang, obrolan offline di sini.'],
  stage_ready: ['準備中…', '准备中…', 'Getting ready…', '準備中…', '준비 중…', 'กำลังเตรียม…', 'Đang chuẩn bị…', 'Menyiapkan…'],
  stage_web: ['查網路…', '查网络…', 'Searching the web…', 'ウェブ検索中…', '웹 검색 중…', 'กำลังค้นเว็บ…', 'Đang tra web…', 'Menelusuri web…'],
  stage_think: ['思考中…', '思考中…', 'Thinking…', '考え中…', '생각 중…', 'กำลังคิด…', 'Đang nghĩ…', 'Berpikir…'],
  stage_reply: ['回覆中…', '回复中…', 'Replying…', '応答中…', '답변 중…', 'กำลังตอบ…', 'Đang trả lời…', 'Membalas…'],
  stage_local_prep: ['地端大腦準備中…', '本地大脑准备中…', 'Warming up the on-device brain…', 'オンデバイス頭脳を準備中…', '온디바이스 두뇌 준비 중…', 'กำลังเตรียมสมองในเครื่อง…', 'Đang khởi động bộ não trên máy…', 'Menyiapkan otak lokal…'],
  local_no_reply: ['地端大腦沒有回應', '本地大脑没有回应', 'The on-device brain did not respond', 'オンデバイス頭脳が応答しません', '온디바이스 두뇌가 응답하지 않습니다', 'สมองในเครื่องไม่ตอบสนอง', 'Bộ não trên máy không phản hồi', 'Otak lokal tidak merespons'],
  call_failed: ['呼叫失敗', '调用失败', 'Request failed', '呼び出し失敗', '호출 실패', 'เรียกไม่สำเร็จ', 'Gọi thất bại', 'Panggilan gagal'],
  stage_pick_tool: ['判斷要用哪個能力…', '判断要用哪个能力…', 'Choosing the right capability…', '使う能力を判定中…', '능력 판단 중…', 'กำลังเลือกความสามารถ…', 'Đang chọn khả năng…', 'Memilih kemampuan…'],
  kit_image_done: ['這是我照「{p}」生的圖（{via}）。', '这是按「{p}」生成的图片（{via}）。', 'Generated from “{p}” ({via}).', '「{p}」で生成しました（{via}）。', '“{p}”(으)로 생성했습니다 ({via}).', 'สร้างจาก “{p}” แล้ว ({via})', 'Đã tạo từ “{p}” ({via}).', 'Dibuat dari “{p}” ({via}).'],
  gen_with:['用 {n} 生圖中…', '用 {n} 生图中…', 'Generating with {n}…', '{n} で生成中…', '{n}(으)로 생성 중…', 'กำลังสร้างด้วย {n}…', 'Đang tạo bằng {n}…', 'Membuat dengan {n}…'],
  gen_free_wait: ['免費服務生圖中，大約 10～30 秒…', '免费服务生图中，大约 10～30 秒…', 'Free service is generating, roughly 10–30 s…', '無料サービスで生成中、10〜30秒ほど…', '무료 서비스로 생성 중, 약 10~30초…', 'บริการฟรีกําลังสร้าง ราว 10–30 วินาที…', 'Dịch vụ miễn phí đang tạo, khoảng 10–30 giây…', 'Layanan gratis membuat, sekitar 10–30 detik…'],
  kind_bg:['去背', '去背', 'Background', '背景除去', '배경 제거', 'ลบพื้นหลัง', 'Xóa nền', 'Hapus latar'],
  kind_chat: ['離線聊天', '离线聊天', 'Offline chat', 'オフライン会話', '오프라인 채팅', 'แชทออฟไลน์', 'Chat offline', 'Obrolan offline'],
  kind_dictate: ['即時聽打（地端）', '实时听写（本地）', 'Live dictation', '聞き取り入力', '실시간 받아쓰기', 'ถอดเสียงสด', 'Nghe gõ chữ', 'Dikte langsung'],
  kind_upscale: ['放大', '放大', 'Upscale', '拡大', '확대', 'ขยายภาพ', 'Phóng to', 'Perbesar'],
  kind_image: ['生圖', '生图', 'Image', '画像生成', '이미지 생성', 'สร้างรูป', 'Tạo ảnh', 'Buat gambar'],
  kind_ocr: ['掃描文字', '扫描文字', 'Text scan', '文字スキャン', '문자 스캔', 'สแกนข้อความ', 'Quét chữ', 'Pindai teks'],
  kind_video: ['圖片生影片', '图片生成视频', 'Image to video', '画像から動画', '이미지→동영상', 'รูปเป็นวิดีโอ', 'Ảnh thành video', 'Gambar ke video'],
  kit_local_image_offline:['本機生圖要手機 App 才能用。', '本地生图要手机 App 才能用。', 'On-device image generation needs the phone app.', 'オンデバイス画像生成はアプリが必要です。', '온디바이스 이미지 생성은 앱이 필요합니다.', 'สร้างรูปในเครื่องต้องใช้แอป', 'Tạo ảnh trên máy cần ứng dụng.', 'Pembuatan gambar lokal butuh aplikasi.'],
  kit_local_image_missing: [
    '本機生圖模型還沒下載。到「地端模型」找到「Bonsai 4B」按安裝，下載完就能離線生圖。',
    '本地生图模型还没下载。到「本地模型」找到「Bonsai 4B」点安装，下载完就能离线生图。',
    'The on-device image model is not downloaded. Install “Bonsai 4B” in On-device, then it works offline.',
    'オンデバイス画像モデルが未取得です。オンデバイスで「Bonsai 4B」をインストールしてください。',
    '온디바이스 이미지 모델이 없습니다. 온디바이스에서 “Bonsai 4B”를 설치하세요.',
    'ยังไม่ได้ดาวน์โหลดโมเดลสร้างรูป ติดตั้ง “Bonsai 4B” ในหน้าต่างในเครื่อง',
    'Chưa tải mô hình tạo ảnh. Cài “Bonsai 4B” trong Mô hình máy.',
    'Model gambar lokal belum diunduh. Pasang “Bonsai 4B” di Model lokal.',
  ],
  kit_local_image_working: ['本機生圖中…（第一張要載入模型，約 1 分鐘）', '本地生图中…（第一张要载入模型，约 1 分钟）', 'Generating on-device… (first image loads the model, about a minute)', 'オンデバイス生成中…（初回はモデル読み込みで約1分）', '온디바이스 생성 중…(첫 이미지는 모델 로드로 약 1분)', 'กำลังสร้างในเครื่อง… (รูปแรกโหลดโมเดลราวหนึ่งนาที)', 'Đang tạo trên máy… (ảnh đầu nạp mô hình, khoảng một phút)', 'Membuat di perangkat… (gambar pertama memuat model, sekitar semenit)'],
  kit_local_image_done: ['這是我在地端算的圖（{p}，{s} 秒，種子 {seed}）。長按這張圖可以存下來。', '这是我在本地算的图（{p}，{s} 秒，种子 {seed}）。长按图片可以保存。', 'Generated on-device ({p}, {s}s, seed {seed}). Long-press to save.', 'オンデバイスで生成しました（{p}、{s} 秒、シード {seed}）。長押しで保存できます。', '온디바이스에서 생성했습니다({p}, {s}초, 시드 {seed}). 길게 눌러 저장하세요.', 'สร้างในเครื่องแล้ว ({p}, {s} วินาที, ซีด {seed}) กดค้างเพื่อบันทึก', 'Đã tạo trên máy ({p}, {s} giây, seed {seed}). Nhấn giữ để lưu.', 'Dibuat di perangkat ({p}, {s} detik, seed {seed}). Tekan lama untuk menyimpan.'],
  kit_local_image_fail: ['本機生圖失敗：', '本地生图失败：', 'On-device generation failed: ', 'オンデバイス生成に失敗：', '온디바이스 생성 실패: ', 'สร้างรูปในเครื่องล้มเหลว: ', 'Tạo ảnh trên máy thất bại: ', 'Pembuatan lokal gagal: '],
  kit_video_soon: ['影片生成模型還沒下載（0.10.0 才有），先到「地端模型」看進度。', '视频生成模型还没下载（0.10.0 才有），先到「本地模型」看进度。', 'The video model is not downloaded yet; check progress in On-device.', '動画モデルはまだ未取得です。オンデバイスで進捗を確認してください。', '동영상 모델이 아직 없습니다. 온디바이스에서 진행 상황을 보세요.', 'ยังไม่มีโมเดลวิดีโอ ดูความคืบหน้าในหน้าต่างในเครื่อง', 'Chưa có mô hình video; xem tiến độ trong Mô hình máy.', 'Model video belum ada; cek kemajuan di Model lokal.'],
  kit_unknown: ['不認得這個工具：', '不认识这个工具：', 'Unknown tool: ', '不明なツール：', '알 수 없는 도구: ', 'ไม่รู้จักเครื่องมือ: ', 'Công cụ không rõ: ', 'Alat tidak dikenal: '],
  kit_live_phone_only: ['即時聽翻譯要手機 App 才能用。', '即时听译要手机 App 才能用。', 'Live translation needs the phone app.', '聞き取り翻訳はスマホアプリが必要です。', '실시간 번역은 앱이 필요합니다.', 'แปลสดต้องใช้แอป', 'Dịch trực tiếp cần ứng dụng.', 'Terjemahan langsung butuh aplikasi.'],
  /* MODEL_KIND_AND_DESC_END */
};

const STORAGE = 'ai_company_locale_v1';

let current: Locale = 'zh-Hant';
const listeners = new Set<() => void>();

function detect(): Locale {
  const raw =
    (typeof navigator !== 'undefined' && (navigator.languages?.[0] || navigator.language)) || 'zh-Hant';
  const s = String(raw).toLowerCase();
  if (s.startsWith('zh')) {
    if (s.includes('hk') || s.includes('mo') || s.includes('hant-hk')) return 'zh-HK';
    if (s.includes('hant') || s.includes('tw')) return 'zh-Hant';
    if (s.includes('hans') || s.includes('cn') || s.includes('sg')) return 'zh-Hans';
    return 'zh-Hant';
  }
  if (s.startsWith('ja')) return 'ja';
  if (s.startsWith('ko')) return 'ko';
  if (s.startsWith('th')) return 'th';
  if (s.startsWith('vi')) return 'vi';
  if (s.startsWith('id') || s.startsWith('in')) return 'id';
  if (s.startsWith('en')) return 'en';
  return 'zh-Hant';
}

export async function initLocale(): Promise<void> {
  const { value } = await Preferences.get({ key: STORAGE });
  const saved = value as Locale | null;
  if (saved && LOCALES.some((l) => l.id === saved)) current = saved;
  else current = detect();
  listeners.forEach((l) => l());
}

export async function setLocale(l: Locale): Promise<void> {
  current = l;
  await Preferences.set({ key: STORAGE, value: l });
  listeners.forEach((fn) => fn());
}

export function getLocale(): Locale {
  return current;
}

export function useLocale(): Locale {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getLocale,
    getLocale,
  );
}

export function t(key: string, vars?: Record<string, string | number>): string {
  let s: string;
  if (current === 'zh-HK' && HK[key]) s = HK[key];
  else {
    const row = D[key];
    s = row ? row[IDX[current]] : key;
  }
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ''));
}

/** 給 AI 的語言指示：所有回覆都用介面語言 */
export function replyLanguagePrompt(): string {
  const name = LANG_NAME[current];
  return (
    'Reply language: always answer in ' +
    name +
    '. The interface language is ' +
    name +
    '; follow it unless the user explicitly asks for another language.'
  );
}

export function localeName(l: Locale = current): string {
  return LANG_NAME[l];
}

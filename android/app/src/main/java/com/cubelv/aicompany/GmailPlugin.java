package com.cubelv.aicompany;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Date;
import java.util.List;
import java.util.Properties;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

import javax.mail.Address;
import javax.mail.AuthenticationFailedException;
import javax.mail.BodyPart;
import javax.mail.FetchProfile;
import javax.mail.Flags;
import javax.mail.Folder;
import javax.mail.Message;
import javax.mail.MessagingException;
import javax.mail.Multipart;
import javax.mail.Part;
import javax.mail.PasswordAuthentication;
import javax.mail.Session;
import javax.mail.Store;
import javax.mail.Transport;
import javax.mail.UIDFolder;
import javax.mail.internet.InternetAddress;
import javax.mail.internet.MimeMessage;
import javax.mail.internet.MimeUtility;
import javax.mail.search.AndTerm;
import javax.mail.search.BodyTerm;
import javax.mail.search.ComparisonTerm;
import javax.mail.search.FromStringTerm;
import javax.mail.search.OrTerm;
import javax.mail.search.ReceivedDateTerm;
import javax.mail.search.SearchTerm;
import javax.mail.search.SubjectTerm;

/**
 * Gmail 外掛（v0.50.55）：原生 JavaMail（com.sun.mail:android-mail）走
 * imap.gmail.com:993（IMAPS）搜尋／讀信、smtp.gmail.com:465（SMTPS）寄信，
 * 用 Gmail「應用程式密碼」登入（不是 Google 帳號密碼）。
 * 選 JavaMail 而非手寫 socket：MIME 多段、編碼字（encoded-word）、base64／
 * quoted-printable、字元集轉換都由成熟函式庫處理；JS IMAP 套件在 WebView 裡
 * 沒有原始 socket／TLS 可用。代價是 APK 多約 734KB（android-mail＋activation）。
 * 密碼由 JS 每次呼叫傳入（存在 Preferences，與其他 API 金鑰同方式），
 * 原生端不落地、不寫 log，錯誤訊息一律把密碼字串剔除。
 * 所有網路操作在背景執行緒，失敗回 ok=false + errorType（auth/network/other）。
 */
@CapacitorPlugin(name = "Gmail")
public class GmailPlugin extends Plugin {

    private static final String IMAP_HOST = "imap.gmail.com";
    private static final int IMAP_PORT = 993;
    private static final String SMTP_HOST = "smtp.gmail.com";
    private static final int SMTP_PORT = 465;
    private static final int TIMEOUT_MS = 25000;
    private static final int MAX_BODY_CHARS = 8000;

    /** 單執行緒＋有界 queue：大量呼叫不會無限累積（滿了直接回錯誤） */
    private final ExecutorService executor = new ThreadPoolExecutor(
            1, 1, 0L, TimeUnit.MILLISECONDS, new ArrayBlockingQueue<>(8));

    private interface MailTask {
        JSObject run() throws Exception;
    }

    /** 寄信階段追蹤：sendMessage 已開始後的逾時＝可能已寄出 */
    private static final class SendPhase {
        volatile boolean sending;
        volatile String messageId;
    }

    private void runAsync(PluginCall call, String email, String password, MailTask task) {
        runAsync(call, email, password, task, null);
    }

    private void runAsync(PluginCall call, String email, String password, MailTask task,
                          SendPhase phase) {
        try {
            executor.execute(() -> runTask(call, password, task, phase));
        } catch (RejectedExecutionException e) {
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("errorType", "other");
            ret.put("error", "郵件佇列已滿，請稍後再試");
            if (phase != null && phase.messageId != null) ret.put("messageId", phase.messageId);
            call.resolve(ret);
        }
    }

    private void runTask(PluginCall call, String password, MailTask task, SendPhase phase) {
        {
            try {
                JSObject ret = task.run();
                ret.put("ok", true);
                call.resolve(ret);
            } catch (Exception e) {
                JSObject ret = new JSObject();
                ret.put("ok", false);
                ret.put("errorType", classify(e));
                ret.put("error", sanitize(messageOf(e), password));
                if (phase != null) {
                    if (phase.messageId != null) ret.put("messageId", phase.messageId);
                    // 已進入 sendMessage 後的網路逾時：信可能已寄出，不要重寄
                    if (phase.sending && "network".equals(classify(e))) {
                        ret.put("possiblySent", true);
                    }
                }
                call.resolve(ret);
            }
        }
    }

    private String classify(Exception e) {
        Throwable t = e;
        while (t != null) {
            if (t instanceof AuthenticationFailedException) return "auth";
            String name = t.getClass().getName();
            if (name.contains("UnknownHost") || name.contains("ConnectException")
                    || name.contains("SocketTimeout") || name.contains("SocketException")) {
                return "network";
            }
            String m = t.getMessage() == null ? "" : t.getMessage();
            if (m.contains("535") || m.contains("Invalid credentials")
                    || m.contains("Username and Password not accepted")
                    || m.contains("Application-specific password required")) {
                return "auth";
            }
            t = t.getCause();
        }
        return "other";
    }

    private String messageOf(Exception e) {
        String m = e.getMessage();
        if (m == null || m.trim().isEmpty()) m = e.getClass().getSimpleName();
        return m.length() > 300 ? m.substring(0, 300) : m;
    }

    private String sanitize(String s, String password) {
        if (s == null) return "";
        String out = s;
        if (password != null && !password.isEmpty()) {
            out = out.replace(password, "******");
            if (password.length() == 16) {
                String spaced = password.substring(0, 4) + " " + password.substring(4, 8)
                        + " " + password.substring(8, 12) + " " + password.substring(12, 16);
                out = out.replace(spaced, "******");
            }
        }
        return out;
    }

    private Session session(final String email, final String password) {
        Properties p = new Properties();
        p.put("mail.store.protocol", "imaps");
        p.put("mail.imaps.host", IMAP_HOST);
        p.put("mail.imaps.port", String.valueOf(IMAP_PORT));
        p.put("mail.imaps.ssl.enable", "true");
        p.put("mail.imaps.connectiontimeout", String.valueOf(TIMEOUT_MS));
        p.put("mail.imaps.timeout", String.valueOf(TIMEOUT_MS));
        p.put("mail.imaps.writetimeout", String.valueOf(TIMEOUT_MS));
        p.put("mail.transport.protocol", "smtps");
        p.put("mail.smtps.host", SMTP_HOST);
        p.put("mail.smtps.port", String.valueOf(SMTP_PORT));
        p.put("mail.smtps.ssl.enable", "true");
        p.put("mail.smtps.auth", "true");
        p.put("mail.smtps.connectiontimeout", String.valueOf(TIMEOUT_MS));
        p.put("mail.smtps.timeout", String.valueOf(TIMEOUT_MS));
        p.put("mail.smtps.writetimeout", String.valueOf(TIMEOUT_MS));
        return Session.getInstance(p, new javax.mail.Authenticator() {
            @Override
            protected PasswordAuthentication getPasswordAuthentication() {
                return new PasswordAuthentication(email, password);
            }
        });
    }

    private Store connectImap(Session session, String email, String password) throws MessagingException {
        Store store = session.getStore("imaps");
        store.connect(IMAP_HOST, IMAP_PORT, email, password);
        return store;
    }

    private void closeQuietly(Folder folder, Store store) {
        try {
            if (folder != null && folder.isOpen()) folder.close(false);
        } catch (Exception ignored) {
        }
        try {
            if (store != null && store.isConnected()) store.close();
        } catch (Exception ignored) {
        }
    }

    /** 連線測試：IMAP 與 SMTP 都登入成功才算 ok */
    @PluginMethod
    public void testConnection(PluginCall call) {
        final String email = call.getString("email", "");
        final String password = call.getString("password", "");
        runAsync(call, email, password, () -> {
            Session session = session(email, password);
            Store store = connectImap(session, email, password);
            closeQuietly(null, store);
            Transport transport = session.getTransport("smtps");
            try {
                transport.connect(SMTP_HOST, SMTP_PORT, email, password);
            } finally {
                try {
                    transport.close();
                } catch (Exception ignored) {
                }
            }
            return new JSObject();
        });
    }

    /**
     * 搜尋收件匣：from／subject／query（主旨或內文）／days（最近幾天）可組合，
     * 回傳最新 limit 封（uid、寄件者、主旨、日期、摘要）。
     */
    @PluginMethod
    public void search(PluginCall call) {
        final String email = call.getString("email", "");
        final String password = call.getString("password", "");
        final String from = trimOrEmpty(call.getString("from", ""));
        final String subject = trimOrEmpty(call.getString("subject", ""));
        final String query = trimOrEmpty(call.getString("query", ""));
        final int days = call.getInt("days", 0);
        final int limit = Math.max(1, Math.min(30, call.getInt("limit", 10)));
        runAsync(call, email, password, () -> {
            Session session = session(email, password);
            Store store = null;
            Folder folder = null;
            try {
                store = connectImap(session, email, password);
                folder = store.getFolder("INBOX");
                folder.open(Folder.READ_ONLY);
                List<SearchTerm> terms = new ArrayList<>();
                if (!from.isEmpty()) terms.add(new FromStringTerm(from));
                if (!subject.isEmpty()) terms.add(new SubjectTerm(subject));
                if (!query.isEmpty()) {
                    terms.add(new OrTerm(new SubjectTerm(query), new BodyTerm(query)));
                }
                if (days > 0) {
                    Date since = new Date(System.currentTimeMillis() - days * 24L * 60 * 60 * 1000);
                    terms.add(new ReceivedDateTerm(ComparisonTerm.GE, since));
                }
                Message[] found;
                if (terms.isEmpty()) {
                    int total = folder.getMessageCount();
                    int start = Math.max(1, total - limit + 1);
                    found = total == 0 ? new Message[0] : folder.getMessages(start, total);
                } else {
                    SearchTerm term = terms.size() == 1
                            ? terms.get(0)
                            : new AndTerm(terms.toArray(new SearchTerm[0]));
                    found = folder.search(term);
                }
                FetchProfile fp = new FetchProfile();
                fp.add(FetchProfile.Item.ENVELOPE);
                fp.add(UIDFolder.FetchProfileItem.UID);
                folder.fetch(found, fp);
                List<Message> sorted = new ArrayList<>(Arrays.asList(found));
                sorted.sort(Comparator.comparingLong(GmailPlugin::dateOf).reversed());
                JSArray items = new JSArray();
                UIDFolder uidFolder = folder instanceof UIDFolder ? (UIDFolder) folder : null;
                int n = 0;
                for (Message msg : sorted) {
                    if (n >= limit) break;
                    n++;
                    JSObject item = new JSObject();
                    item.put("uid", uidFolder == null ? -1 : uidFolder.getUID(msg));
                    item.put("from", addressText(msg.getFrom()));
                    item.put("subject", safeSubject(msg));
                    item.put("date", dateOf(msg));
                    item.put("unread", !msg.isSet(Flags.Flag.SEEN));
                    item.put("snippet", snippetOf(msg));
                    items.put(item);
                }
                JSObject ret = new JSObject();
                ret.put("items", items);
                ret.put("total", found.length);
                return ret;
            } finally {
                closeQuietly(folder, store);
            }
        });
    }

    /** 讀一封信全文（純文字優先，HTML 去標籤備援，截斷 8000 字；附件只列檔名） */
    @PluginMethod
    public void read(PluginCall call) {
        final String email = call.getString("email", "");
        final String password = call.getString("password", "");
        final long uid = call.getLong("uid", -1L);
        runAsync(call, email, password, () -> {
            Session session = session(email, password);
            Store store = null;
            Folder folder = null;
            try {
                store = connectImap(session, email, password);
                folder = store.getFolder("INBOX");
                folder.open(Folder.READ_ONLY);
                if (!(folder instanceof UIDFolder)) {
                    throw new MessagingException("伺服器不支援 UID 讀信");
                }
                Message msg = ((UIDFolder) folder).getMessageByUID(uid);
                if (msg == null) throw new MessagingException("找不到這封信（uid=" + uid + "），可能已被刪除或移動");
                StringBuilder plain = new StringBuilder();
                StringBuilder html = new StringBuilder();
                List<String> attachments = new ArrayList<>();
                collectText(msg, plain, html, attachments);
                String body = plain.length() > 0 ? plain.toString() : stripHtml(html.toString());
                boolean truncated = body.length() > MAX_BODY_CHARS;
                if (truncated) body = body.substring(0, MAX_BODY_CHARS);
                JSObject ret = new JSObject();
                ret.put("uid", uid);
                ret.put("from", addressText(msg.getFrom()));
                ret.put("to", addressText(msg.getRecipients(Message.RecipientType.TO)));
                ret.put("subject", safeSubject(msg));
                ret.put("date", dateOf(msg));
                ret.put("body", body.trim());
                ret.put("truncated", truncated);
                JSArray att = new JSArray();
                for (String name : attachments) att.put(name);
                ret.put("attachments", att);
                return ret;
            } finally {
                closeQuietly(folder, store);
            }
        });
    }

    /** 寄純文字信（直接寄出，不經核准層；JS 端有 TaskMachine＋診斷紀錄） */
    @PluginMethod
    public void send(PluginCall call) {
        final String email = call.getString("email", "");
        final String password = call.getString("password", "");
        final String to = trimOrEmpty(call.getString("to", ""));
        final String subject = call.getString("subject", "");
        final String body = call.getString("body", "");
        final String messageId = call.getString("messageId", "");
        final SendPhase phase = new SendPhase();
        phase.messageId = messageId == null || messageId.isEmpty() ? null : messageId;
        runAsync(call, email, password, () -> {
            Session session = session(email, password);
            MimeMessage msg = new MimeMessage(session);
            msg.setFrom(new InternetAddress(email));
            msg.setRecipients(Message.RecipientType.TO, InternetAddress.parse(to));
            msg.setSubject(subject == null ? "" : subject, "UTF-8");
            msg.setText(body == null ? "" : body, "UTF-8");
            msg.setSentDate(new Date());
            if (phase.messageId != null) {
                // 自訂 Message-ID：逾時可能已寄出時可到寄件備份核對，避免重寄
                msg.setHeader("Message-ID", phase.messageId);
            }
            Transport transport = session.getTransport("smtps");
            try {
                transport.connect(SMTP_HOST, SMTP_PORT, email, password);
                phase.sending = true;
                transport.sendMessage(msg, msg.getAllRecipients());
            } finally {
                try {
                    transport.close();
                } catch (Exception ignored) {
                }
            }
            JSObject ret = new JSObject();
            ret.put("to", to);
            if (phase.messageId != null) ret.put("messageId", phase.messageId);
            return ret;
        }, phase);
    }

    private static String trimOrEmpty(String s) {
        return s == null ? "" : s.trim();
    }

    private static long dateOf(Message msg) {
        try {
            Date d = msg.getReceivedDate();
            if (d == null) d = msg.getSentDate();
            return d == null ? 0 : d.getTime();
        } catch (Exception e) {
            return 0;
        }
    }

    private static String safeSubject(Message msg) {
        try {
            String s = msg.getSubject();
            return s == null ? "(無主旨)" : s;
        } catch (Exception e) {
            return "(無主旨)";
        }
    }

    private static String addressText(Address[] addresses) {
        if (addresses == null || addresses.length == 0) return "";
        StringBuilder sb = new StringBuilder();
        for (Address a : addresses) {
            if (sb.length() > 0) sb.append(", ");
            sb.append(a.toString());
        }
        return sb.toString();
    }

    private String snippetOf(Message msg) {
        try {
            if (msg.getSize() > 300000) return "";
            StringBuilder plain = new StringBuilder();
            StringBuilder html = new StringBuilder();
            collectText(msg, plain, html, new ArrayList<>());
            String text = plain.length() > 0 ? plain.toString() : stripHtml(html.toString());
            text = text.replaceAll("\\s+", " ").trim();
            return text.length() > 200 ? text.substring(0, 200) + "…" : text;
        } catch (Exception e) {
            return "";
        }
    }

    private void collectText(Part part, StringBuilder plain, StringBuilder html,
                             List<String> attachments) throws Exception {
        collectText(part, plain, html, attachments, 0, new int[]{0});
    }

    /** 遞迴收集 text/plain（優先）與 text/html，附件只記檔名；深度/份數/字數都有上限，防惡意郵件爆記憶體 */
    private void collectText(Part part, StringBuilder plain, StringBuilder html,
                             List<String> attachments, int depth, int[] partCount) throws Exception {
        if (depth > 10 || ++partCount[0] > 100) return;
        if (plain.length() > 65536 && html.length() > 65536) return;
        String disposition = part.getDisposition();
        if (Part.ATTACHMENT.equalsIgnoreCase(disposition)) {
            String name = part.getFileName();
            if (name != null && !name.isEmpty()) {
                try {
                    name = MimeUtility.decodeText(name);
                } catch (Exception ignored) {
                }
                if (attachments.size() < 50) attachments.add(name);
            }
            return;
        }
        if (part.isMimeType("text/plain")) {
            Object content = part.getContent();
            if (content instanceof String && plain.length() <= 65536) {
                String c = (String) content;
                plain.append(c, 0, Math.min(c.length(), 65536)).append("\n");
            }
        } else if (part.isMimeType("text/html")) {
            Object content = part.getContent();
            if (content instanceof String && html.length() <= 65536) {
                String c = (String) content;
                html.append(c, 0, Math.min(c.length(), 65536)).append("\n");
            }
        } else if (part.isMimeType("multipart/*")) {
            Object content = part.getContent();
            if (content instanceof Multipart) {
                Multipart mp = (Multipart) content;
                for (int i = 0; i < mp.getCount(); i++) {
                    BodyPart bp = mp.getBodyPart(i);
                    collectText(bp, plain, html, attachments, depth + 1, partCount);
                }
            }
        }
    }

    private static String stripHtml(String html) {
        if (html == null || html.isEmpty()) return "";
        String s = html.replaceAll("(?is)<(script|style)[^>]*>.*?</\\1>", " ");
        s = s.replaceAll("(?i)<br\\s*/?>", "\n");
        s = s.replaceAll("(?i)</(p|div|tr|li|h[1-6])>", "\n");
        s = s.replaceAll("<[^>]+>", " ");
        s = s.replace("&nbsp;", " ").replace("&amp;", "&")
                .replace("&lt;", "<").replace("&gt;", ">")
                .replace("&quot;", "\"").replace("&#39;", "'");
        return s.replaceAll("[ \\t]+", " ").replaceAll("\\n{3,}", "\n\n").trim();
    }
}

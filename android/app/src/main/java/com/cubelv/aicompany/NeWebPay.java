package com.cubelv.aicompany;

import org.json.JSONObject;

import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.Map;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * 藍新金流（NewebPay）MPG 一次性付款，商店跟 ETF 全能王同一組。
 *
 * 流程：App 建單加密 → 內建瀏覽器送出信用卡頁 → 買家付款後返回 → App 用
 * QueryTradeInfo 向藍新確認一次，確認過才把到期日往後加。
 * 因為這個 App 沒有後端，簽章與查詢都在手機上做。
 */
public final class NeWebPay {

    private NeWebPay() {
    }

    /** 商店代號（不是秘密，付款表單本來就明文送） */
    public static final String MERCHANT_ID = "MS1842016828";
    private static final String HASH_KEY = "Svr5Psj5qB3tU4ibyLuerw782dRkHPGq";
    private static final String HASH_IV = "PmOny2DjnBwUN5yC";

    public static final String GATEWAY = "https://core.newebpay.com/MPG/mpg_gateway";
    private static final String QUERY_URL = "https://core.newebpay.com/API/QueryTradeInfo";
    /** 付款完成後藍新導回的網址：App 攔到就關頁面，再自行查詢確認 */
    public static final String RETURN_URL = "https://app.cubelv.com/newebpay/return";

    public static final int AMT_MONTH = 59;
    public static final int AMT_YEAR = 649;
    public static final int DAYS_MONTH = 30;
    public static final int DAYS_YEAR = 365;

    public static boolean configured() {
        return !MERCHANT_ID.isEmpty() && !HASH_KEY.isEmpty() && !HASH_IV.isEmpty();
    }

    public static int amountOf(String plan) {
        return "year".equals(plan) ? AMT_YEAR : AMT_MONTH;
    }

    public static int daysOf(String plan) {
        return "year".equals(plan) ? DAYS_YEAR : DAYS_MONTH;
    }

    /**
     * 商店訂單編號：AICOMP + 方案(M/Y) + 10 位秒級時間 + X + 4 碼隨機 = 22 字元。
     * 藍新上限 30 字元；隨機碼讓同一秒兩筆也不會撞號。
     */
    public static String buildOrderNo(String plan) {
        String planChar = "year".equals(plan) ? "Y" : "M";
        String rand = String.format("%04X", (int) (Math.random() * 0xffff));
        long ts = System.currentTimeMillis() / 1000L;
        return "AICOMP" + planChar + ts + "X" + rand;
    }

    public static String planOf(String orderNo) {
        if (orderNo == null || orderNo.length() < 8 || !orderNo.startsWith("AICOMP")) return "";
        return orderNo.charAt(6) == 'Y' ? "year" : "month";
    }

    /** 建單：回傳可以直接 POST 到藍新的表單內容與訂單編號 */
    public static JSONObject createOrder(String plan) throws Exception {
        if (!configured()) throw new Exception("藍新金流尚未設定");
        String p = "year".equals(plan) ? "year" : "month";
        int amt = amountOf(p);
        String orderNo = buildOrderNo(p);
        String itemDesc = "AI智能公司 App " + ("year".equals(p) ? "年繳" : "月繳");
        long ts = System.currentTimeMillis() / 1000L;
        Map<String, String> params = new LinkedHashMap<>();
        params.put("MerchantID", MERCHANT_ID);
        params.put("RespondType", "JSON");
        params.put("TimeStamp", String.valueOf(ts));
        params.put("Version", "2.0");
        params.put("MerchantOrderNo", orderNo);
        params.put("Amt", String.valueOf(amt));
        params.put("ItemDesc", itemDesc);
        params.put("ReturnURL", RETURN_URL);
        params.put("LoginType", "0");
        params.put("LangType", "zh-TW");
        String tradeInfo = aesEncrypt(queryString(params));
        String tradeSha = sha256("HashKey=" + HASH_KEY + "&" + tradeInfo + "&HashIV=" + HASH_IV);
        Map<String, String> form = new LinkedHashMap<>();
        form.put("MerchantID", MERCHANT_ID);
        form.put("TradeInfo", tradeInfo);
        form.put("TradeSha", tradeSha);
        form.put("Version", "2.0");
        JSONObject out = new JSONObject();
        out.put("orderNo", orderNo);
        out.put("amt", amt);
        out.put("plan", p);
        out.put("formBody", queryString(form));
        return out;
    }

    /** 向藍新查一筆訂單：paid=true 才算真的付了 */
    public static JSONObject query(String orderNo, int amt) throws Exception {
        Map<String, String> params = new LinkedHashMap<>();
        params.put("MerchantID", MERCHANT_ID);
        params.put("Version", "1.3");
        params.put("RespondType", "JSON");
        params.put("CheckValue", sha256("IV=" + HASH_IV + "&Amt=" + amt + "&MerchantID=" + MERCHANT_ID
                + "&MerchantOrderNo=" + orderNo + "&Key=" + HASH_KEY));
        params.put("TimeStamp", String.valueOf(System.currentTimeMillis() / 1000L));
        params.put("MerchantOrderNo", orderNo);
        params.put("Amt", String.valueOf(amt));
        HttpURLConnection c = (HttpURLConnection) new URL(QUERY_URL).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(30000);
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        c.getOutputStream().write(queryString(params).getBytes(StandardCharsets.UTF_8));
        int code = c.getResponseCode();
        String body = readAll(code / 100 == 2 ? c.getInputStream() : c.getErrorStream());
        c.disconnect();
        JSONObject out = new JSONObject();
        out.put("orderNo", orderNo);
        out.put("amt", amt);
        if (code / 100 != 2) {
            out.put("paid", false);
            out.put("message", "藍新回應 " + code);
            return out;
        }
        JSONObject json = new JSONObject(body);
        if (!"SUCCESS".equals(json.optString("Status"))) {
            out.put("paid", false);
            out.put("message", json.optString("Message", "查不到這筆訂單"));
            return out;
        }
        JSONObject r = json.optJSONObject("Result");
        if (r == null) r = new JSONObject();
        out.put("paid", "1".equals(r.optString("TradeStatus")));
        out.put("tradeNo", r.optString("TradeNo", ""));
        out.put("payTime", r.optString("PayTime", ""));
        out.put("message", out.optBoolean("paid") ? "付款成功" : "這筆訂單還沒付款");
        return out;
    }

    private static String readAll(java.io.InputStream in) throws Exception {
        if (in == null) return "";
        java.io.BufferedReader r = new java.io.BufferedReader(
                new java.io.InputStreamReader(in, StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder();
        String line;
        while ((line = r.readLine()) != null) sb.append(line).append('\n');
        r.close();
        return sb.toString();
    }

    /* ------------------------------------------------------------ 加密 */

    private static String queryString(Map<String, String> params) throws Exception {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> e : params.entrySet()) {
            if (sb.length() > 0) sb.append('&');
            sb.append(URLEncoder.encode(e.getKey(), "UTF-8")).append('=')
                    .append(URLEncoder.encode(e.getValue(), "UTF-8"));
        }
        return sb.toString();
    }

    /** 藍新規格：AES-256-CBC、Key 32 bytes、IV 16 bytes、padding 以 32 bytes 為單位、密文轉 hex */
    private static String aesEncrypt(String plain) throws Exception {
        byte[] data = plain.getBytes(StandardCharsets.UTF_8);
        int pad = 32 - (data.length % 32);
        byte[] padded = new byte[data.length + pad];
        System.arraycopy(data, 0, padded, 0, data.length);
        for (int i = data.length; i < padded.length; i++) padded[i] = (byte) pad;
        Cipher c = Cipher.getInstance("AES/CBC/NoPadding");
        c.init(Cipher.ENCRYPT_MODE,
                new SecretKeySpec(HASH_KEY.getBytes(StandardCharsets.UTF_8), "AES"),
                new IvParameterSpec(HASH_IV.getBytes(StandardCharsets.UTF_8)));
        return hex(c.doFinal(padded), false);
    }

    private static String sha256(String text) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        return hex(md.digest(text.getBytes(StandardCharsets.UTF_8)), true);
    }

    private static String hex(byte[] bytes, boolean upper) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            String h = Integer.toHexString(b & 0xff);
            if (h.length() == 1) sb.append('0');
            sb.append(h);
        }
        return upper ? sb.toString().toUpperCase() : sb.toString();
    }
}

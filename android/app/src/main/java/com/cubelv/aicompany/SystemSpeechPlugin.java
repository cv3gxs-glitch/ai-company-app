package com.cubelv.aicompany;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;

import androidx.core.app.ActivityCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;

/**
 * 手機原生語音辨識（Android 系統內建的 SpeechRecognizer，不用下載模型）。
 * CEO 的麥克風鍵走這個，網頁環境才退回瀏覽器的 Web Speech API。
 */
@CapacitorPlugin(name = "SystemSpeech", requestCodes = {9102})
public class SystemSpeechPlugin extends Plugin {

    private static final int REQ_MIC = 9102;

    private SpeechRecognizer recognizer;
    private PluginCall pendingCall;
    private String pendingLang = "zh-TW";

    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject ret = new JSObject();
        boolean ok;
        try {
            ok = SpeechRecognizer.isRecognitionAvailable(getContext());
        } catch (Throwable e) {
            ok = false;
        }
        ret.put("available", ok);
        call.resolve(ret);
    }

    @PluginMethod
    public void start(final PluginCall call) {
        final String lang = call.getString("lang", "zh-TW");
        if (getContext().checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            // 舊的 pending 先 reject，不要被覆蓋後永遠不 resolve
            if (pendingCall != null) {
                pendingCall.reject("已被新的語音辨識請求取代");
                pendingCall = null;
            }
            pendingCall = call;
            pendingLang = lang;
            ActivityCompat.requestPermissions(getActivity(),
                    new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            return;
        }
        startNow(call, lang);
    }

    private void startNow(final PluginCall call, final String lang) {
        final android.app.Activity activity = getActivity();
        if (activity == null) {
            call.reject("目前沒有畫面可以開語音辨識");
            return;
        }
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                destroyRecognizer();
                try {
                    if (!SpeechRecognizer.isRecognitionAvailable(getContext())) {
                        call.reject("這台手機沒有內建語音辨識服務");
                        return;
                    }
                    recognizer = SpeechRecognizer.createSpeechRecognizer(activity);
                    recognizer.setRecognitionListener(new RecognitionListener() {
                        @Override
                        public void onReadyForSpeech(Bundle params) {
                        }

                        @Override
                        public void onBeginningOfSpeech() {
                        }

                        @Override
                        public void onRmsChanged(float rmsdB) {
                        }

                        @Override
                        public void onBufferReceived(byte[] buffer) {
                        }

                        @Override
                        public void onEndOfSpeech() {
                        }

                        @Override
                        public void onError(int error) {
                            JSObject ret = new JSObject();
                            ret.put("code", error);
                            ret.put("message", errorText(error));
                            notifyListeners("error", ret);
                            destroyRecognizer();
                        }

                        @Override
                        public void onResults(Bundle results) {
                            String text = firstResult(results);
                            JSObject ret = new JSObject();
                            ret.put("text", text);
                            notifyListeners("result", ret);
                            destroyRecognizer();
                        }

                        @Override
                        public void onPartialResults(Bundle partialResults) {
                            String text = firstResult(partialResults);
                            if (text.length() > 0) {
                                JSObject ret = new JSObject();
                                ret.put("text", text);
                                notifyListeners("partial", ret);
                            }
                        }

                        @Override
                        public void onEvent(int eventType, Bundle params) {
                        }
                    });
                    Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
                    intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                            RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
                    intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
                    intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, lang);
                    intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
                    intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
                    recognizer.startListening(intent);
                    JSObject ret = new JSObject();
                    ret.put("started", true);
                    call.resolve(ret);
                } catch (Throwable e) {
                    destroyRecognizer();
                    call.reject("開不了語音辨識：" + e.getMessage());
                }
            }
        });
    }

    private String firstResult(Bundle data) {
        if (data == null) return "";
        ArrayList<String> list = data.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (list == null || list.isEmpty()) return "";
        String s = list.get(0);
        return s == null ? "" : s.trim();
    }

    private String errorText(int code) {
        switch (code) {
            case SpeechRecognizer.ERROR_AUDIO:
                return "麥克風收音出錯";
            case SpeechRecognizer.ERROR_CLIENT:
                return "語音辨識被中斷";
            case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS:
                return "沒有麥克風權限";
            case SpeechRecognizer.ERROR_NETWORK:
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT:
                return "語音辨識需要連網，目前網路不通";
            case SpeechRecognizer.ERROR_NO_MATCH:
                return "沒有聽清楚，請再說一次";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY:
                return "語音辨識忙碌中，請稍後再按";
            case SpeechRecognizer.ERROR_SERVER:
                return "語音辨識服務暫時出錯";
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT:
                return "沒有聽到聲音";
            default:
                return "語音辨識失敗（錯誤 " + code + "）";
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        final android.app.Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (recognizer != null) recognizer.stopListening();
                    } catch (Throwable ignored) {
                    }
                }
            });
        }
        call.resolve();
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        if (pendingCall != null) {
            pendingCall.reject("語音辨識已取消");
            pendingCall = null;
        }
        final android.app.Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    destroyRecognizer();
                }
            });
        }
        call.resolve();
    }

    private void destroyRecognizer() {
        try {
            if (recognizer != null) {
                recognizer.cancel();
                recognizer.destroy();
            }
        } catch (Throwable ignored) {
        }
        recognizer = null;
    }

    @Override
    protected void handleOnDestroy() {
        if (pendingCall != null) {
            pendingCall.reject("語音辨識已關閉");
            pendingCall = null;
        }
        destroyRecognizer();
        super.handleOnDestroy();
    }

    @Override
    public void handleRequestPermissionsResult(int requestCode, String[] permissions,
                                              int[] grantResults) {
        super.handleRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_MIC) return;
        PluginCall call = pendingCall;
        pendingCall = null;
        boolean ok = grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (call == null) return;
        if (!ok) {
            call.reject("沒有麥克風權限，請到系統設定允許麥克風");
            return;
        }
        startNow(call, pendingLang);
    }
}

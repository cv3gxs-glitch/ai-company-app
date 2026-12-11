package com.cubelv.aicompany;

import android.content.Context;
import android.graphics.Bitmap;

import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions;

/**
 * 圖片轉文字：ML Kit 中文辨識（繁體、簡體、英文、數字都吃）。
 * 全程在手機上跑，第一次由 Google Play 服務帶下辨識元件，不用另外下載模型。
 */
final class OcrEngine {

    interface Sink {
        void onResult(String text, int blocks);

        void onError(String message);
    }

    static void recognize(Context ctx, Bitmap bmp, Sink sink) {
        final InputImage image = InputImage.fromBitmap(bmp, 0);
        final TextRecognizer client =
                TextRecognition.getClient(new ChineseTextRecognizerOptions.Builder().build());
        client.process(image)
                .addOnSuccessListener(result -> {
                    try {
                        sink.onResult(result.getText(), result.getTextBlocks().size());
                    } finally {
                        try {
                            client.close();
                        } catch (Throwable ignored) {
                        }
                    }
                })
                .addOnFailureListener(e -> {
                    try {
                        sink.onError(e.getMessage() == null
                                ? e.getClass().getSimpleName() : e.getMessage());
                    } finally {
                        try {
                            client.close();
                        } catch (Throwable ignored) {
                        }
                    }
                });
    }
}

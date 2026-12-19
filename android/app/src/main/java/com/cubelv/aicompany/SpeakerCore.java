package com.cubelv.aicompany;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * 講者分離的純邏輯（不碰 Android／sherpa）：片段合併、餘弦相似度、聲紋比對。
 * TS 端 src/lib/speakerCore.ts 有同一份邏輯與單元測試，改這裡要一起改那邊。
 */
final class SpeakerCore {

    /** 一段「誰在講」：秒為單位 */
    static final class Seg {
        double start;
        double end;
        int speaker;

        Seg(double start, double end, int speaker) {
            this.start = start;
            this.end = end;
            this.speaker = speaker;
        }

        double dur() {
            return Math.max(0, end - start);
        }
    }

    private SpeakerCore() {
    }

    /**
     * 整理 diarization 原始片段：排序 → 同講者相鄰（間隔 ≤ mergeGapSec）合併 →
     * 丟掉太短（&lt; minDurSec）的 → 前後各 padSec 補邊（不超過 totalSec、不與
     * 前一段同講者重疊太多）。不同講者的重疊段保留（同時講話）。
     */
    static List<Seg> mergeSegments(List<Seg> raw, double totalSec,
                                   double mergeGapSec, double minDurSec, double padSec) {
        List<Seg> sorted = new ArrayList<>();
        if (raw != null) {
            for (Seg s : raw) {
                if (s == null) continue;
                double a = Math.max(0, Math.min(s.start, s.end));
                double b = Math.max(0, Math.max(s.start, s.end));
                if (totalSec > 0) b = Math.min(b, totalSec);
                if (b > a) sorted.add(new Seg(a, b, s.speaker));
            }
        }
        sorted.sort((x, y) -> {
            int c = Double.compare(x.start, y.start);
            return c != 0 ? c : Double.compare(x.end, y.end);
        });
        List<Seg> merged = new ArrayList<>();
        for (Seg s : sorted) {
            Seg last = merged.isEmpty() ? null : merged.get(merged.size() - 1);
            if (last != null && last.speaker == s.speaker && s.start - last.end <= mergeGapSec) {
                last.end = Math.max(last.end, s.end);
            } else {
                merged.add(new Seg(s.start, s.end, s.speaker));
            }
        }
        List<Seg> out = new ArrayList<>();
        for (Seg s : merged) {
            if (s.dur() < minDurSec) continue;
            double a = Math.max(0, s.start - padSec);
            double b = s.end + padSec;
            if (totalSec > 0) b = Math.min(b, totalSec);
            Seg prev = out.isEmpty() ? null : out.get(out.size() - 1);
            if (prev != null && prev.speaker == s.speaker && a < prev.end) a = prev.end;
            if (b > a) out.add(new Seg(a, b, s.speaker));
        }
        return out;
    }

    /** 餘弦相似度；任一向量為空或長度不同回 -1 */
    static double cosine(float[] a, float[] b) {
        if (a == null || b == null || a.length == 0 || a.length != b.length) return -1;
        double dot = 0, na = 0, nb = 0;
        for (int i = 0; i < a.length; i++) {
            dot += (double) a[i] * b[i];
            na += (double) a[i] * a[i];
            nb += (double) b[i] * b[i];
        }
        if (na <= 0 || nb <= 0) return -1;
        return dot / (Math.sqrt(na) * Math.sqrt(nb));
    }

    /** 加權平均後正規化（cluster centroid）；weights 可為 null */
    static float[] centroid(List<float[]> vecs, List<Double> weights) {
        if (vecs == null || vecs.isEmpty()) return null;
        int dim = -1;
        for (float[] v : vecs) if (v != null && v.length > 0) { dim = v.length; break; }
        if (dim <= 0) return null;
        double[] acc = new double[dim];
        double wsum = 0;
        for (int i = 0; i < vecs.size(); i++) {
            float[] v = vecs.get(i);
            if (v == null || v.length != dim) continue;
            double w = weights != null && i < weights.size() && weights.get(i) != null
                    ? Math.max(0, weights.get(i)) : 1;
            if (w <= 0) continue;
            for (int j = 0; j < dim; j++) acc[j] += v[j] * w;
            wsum += w;
        }
        if (wsum <= 0) return null;
        double norm = 0;
        for (double x : acc) norm += x * x;
        norm = Math.sqrt(norm);
        if (norm <= 0) return null;
        float[] out = new float[dim];
        for (int j = 0; j < dim; j++) out[j] = (float) (acc[j] / norm);
        return out;
    }

    /**
     * 把 cluster centroid 對到已註冊聲紋：分數 ≥ threshold 才算同一人，
     * 一個聲紋最多認領一個 cluster（分數高的先拿）。
     *
     * @return 每個 cluster 對到的 enrolled index，-1＝沒對到
     */
    static int[] matchEnrolled(List<float[]> centroids, List<float[]> enrolled, double threshold) {
        int n = centroids == null ? 0 : centroids.size();
        int[] assign = new int[n];
        for (int i = 0; i < n; i++) assign[i] = -1;
        if (n == 0 || enrolled == null || enrolled.isEmpty()) return assign;
        // (score, cluster, enrolled) 由高到低貪婪指派
        List<double[]> pairs = new ArrayList<>();
        for (int i = 0; i < n; i++) {
            for (int j = 0; j < enrolled.size(); j++) {
                double s = cosine(centroids.get(i), enrolled.get(j));
                if (s >= threshold) pairs.add(new double[]{s, i, j});
            }
        }
        pairs.sort((x, y) -> Double.compare(y[0], x[0]));
        boolean[] usedEnrolled = new boolean[enrolled.size()];
        for (double[] p : pairs) {
            int ci = (int) p[1], ej = (int) p[2];
            if (assign[ci] >= 0 || usedEnrolled[ej]) continue;
            assign[ci] = ej;
            usedEnrolled[ej] = true;
        }
        return assign;
    }

    /** 出現順序的講者編號（第一個講話的人排前面） */
    static List<Integer> speakerOrder(List<Seg> segs) {
        List<Integer> order = new ArrayList<>();
        if (segs != null) {
            for (Seg s : segs) if (!order.contains(s.speaker)) order.add(s.speaker);
        }
        return Collections.unmodifiableList(order);
    }
}

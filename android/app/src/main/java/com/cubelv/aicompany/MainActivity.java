package com.cubelv.aicompany;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(LocalModelPlugin.class);
        registerPlugin(WebAIPlugin.class);
        super.onCreate(savedInstanceState);
    }
}

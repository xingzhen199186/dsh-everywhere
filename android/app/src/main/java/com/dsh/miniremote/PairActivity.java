package com.dsh.miniremote;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.View;
import android.widget.Button;

import com.google.zxing.integration.android.IntentIntegrator;
import com.google.zxing.integration.android.IntentResult;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.IOException;
import java.security.GeneralSecurityException;

/** P1 先提供粘贴配对链接；扫码留待采用 CameraX 的后续版本实现。 */
public final class PairActivity extends Activity {
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private EditText linkInput;
    private Button submitButton;
    private TextView statusView;
    private boolean destroyed;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        int padding = Math.round(20 * getResources().getDisplayMetrics().density);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setPadding(padding, padding, padding, padding);

        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        TextView title = new TextView(this);
        title.setText(AppLocale.t(this, UiText.t("配对这台手机"), "Pair this phone"));
        title.setTextSize(24);
        head.addView(title, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
        Button langButton = new Button(this);
        langButton.setText(AppLocale.isEn(this) ? UiText.t("中文") : "English");
        langButton.setAllCaps(false);
        langButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                AppLocale.setLocale(PairActivity.this,
                        AppLocale.isEn(PairActivity.this) ? AppLocale.ZH : AppLocale.EN);
                recreate();
            }
        });
        head.addView(langButton);
        layout.addView(head);

        TextView explanation = new TextView(this);
        explanation.setText(AppLocale.t(this,
                UiText.t("打开电脑端 DSH 的手机配对面板，复制任意一枚配对链接后粘贴到这里。链接中的一次性 grant 不是设备凭据。"),
                "Open DSH Remote Settings on your PC, scan the QR code or paste a pairing link here. The one-time grant in the URL is exchanged for a device credential."));
        explanation.setPadding(0, padding / 2, 0, padding);
        layout.addView(explanation);

        linkInput = new EditText(this);
        linkInput.setHint(AppLocale.t(this, UiText.t("粘贴配对链接"), "Paste pairing link"));
        linkInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        linkInput.setMinLines(3);
        layout.addView(linkInput);

        Button scanButton = new Button(this);
        scanButton.setText(AppLocale.t(this, UiText.t("扫二维码"), "Scan QR code"));
        layout.addView(scanButton);

        submitButton = new Button(this);
        submitButton.setText(AppLocale.t(this, UiText.t("开始配对"), "Pair now"));
        layout.addView(submitButton);

        statusView = new TextView(this);
        statusView.setPadding(0, padding / 2, 0, 0);
        layout.addView(statusView);

        setContentView(layout);
        submitButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                submitPairing();
            }
        });
        scanButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                // 扫码走系统相机预览；解出来的就是一整条配对链接，直接填进输入框，
                // 不自动提交——让人先看一眼那条链接属于哪台电脑。
                IntentIntegrator integrator = new IntentIntegrator(PairActivity.this);
                integrator.setDesiredBarcodeFormats(IntentIntegrator.QR_CODE);
                integrator.setPrompt(AppLocale.t(PairActivity.this,
                        UiText.t("对准电脑上的配对二维码"), "Point camera at the QR code on your PC"));
                integrator.setBeepEnabled(false);
                integrator.setOrientationLocked(false);
                integrator.initiateScan();
            }
        });
    }

    private void submitPairing() {
        final PairLink pairLink;
        try {
            pairLink = PairLink.parse(linkInput.getText().toString());
        } catch (IllegalArgumentException e) {
            statusView.setText(e.getMessage());
            return;
        }

        submitButton.setEnabled(false);
        statusView.setText(AppLocale.t(this, UiText.t("正在向电脑交换设备凭据……"), "Exchanging device credential with PC..."));
        Thread thread = new Thread(new Runnable() {
            @Override
            public void run() {
                String message;
                PairingStore.Credentials paired = null;
                try {
                    // 此时尚无设备凭据，一次性 grant 是原生配对接口的唯一鉴权信息。
                    String request = "{\"grant\":" + PairingStore.jsonQuote(pairLink.grant)
                            + ",\"kind\":\"android-app\"}";
                    Net.Response response = Net.postJson(
                            pairLink.baseUrl + "/mini/api/native-pair", request, null);
                    if (response.status == 404 || response.status == 405 || response.status == 501) {
                        message = AppLocale.t(PairActivity.this,
                                UiText.t("服务端还没升级，无法使用原生配对。请先升级电脑端 DSH。"),
                                "Your PC plugin does not support native pairing yet. Please upgrade dsh-everywhere on PC.");
                    } else if (!response.isSuccess()) {
                        message = response.status == 410
                                ? AppLocale.t(PairActivity.this, UiText.t("配对链接已过期，请回电脑重新生成。"), "Pairing link expired. Generate a new one on your PC.")
                                : response.chineseError();
                    } else {
                        paired = PairingStore.Credentials.fromJson(response.body);
                        E2ee.Pair key = pairLink.e2ee;
                        if (key != null && paired.keyId.isEmpty()) {
                            // 电脑那边没存下钥匙：多半是电脑端插件还是旧版。
                            paired = null;
                            message = AppLocale.t(PairActivity.this,
                                    UiText.t("电脑端还没有加密功能，这次配对没有保存。请先升级电脑端插件，再重新扫码。"),
                                    "Your PC plugin has no encryption support yet, so nothing was saved. Update dsh-everywhere on the PC and scan again.");
                        } else if (!E2ee.matches(key, paired.keyId, paired.keyFp)) {
                            // 电脑存下的钥匙和二维码里那把不是同一把：宁可不配对，也不要一个"看着成功"的配对。
                            paired = null;
                            message = AppLocale.t(PairActivity.this,
                                    UiText.t("电脑那边存的钥匙和二维码对不上，这次配对没有保存。请回电脑上刷新二维码再扫一次。"),
                                    "The key stored on the PC does not match the QR code. Nothing was saved — refresh the QR code on your PC and scan again.");
                        } else {
                            if (key != null) {
                                paired = paired.withE2eeRk(key.rkText());
                            }
                            new PairingStore(PairActivity.this).save(paired);
                            message = AppLocale.t(PairActivity.this, UiText.t("配对成功。"), "Paired successfully.");
                        }
                    }
                } catch (IOException e) {
                    message = e.getMessage();
                } catch (GeneralSecurityException e) {
                    message = AppLocale.t(PairActivity.this,
                            UiText.t("无法把设备凭据安全保存到本机，请检查系统锁屏设置后重试。"),
                            "Unable to store credentials securely. Check device lock settings and retry.");
                } catch (RuntimeException e) {
                    message = AppLocale.t(PairActivity.this,
                            UiText.t("配对响应无法处理，请确认电脑端已经升级。"),
                            "Invalid pairing response. Make sure the PC plugin is up to date.");
                }

                final PairingStore.Credentials result = paired;
                final String resultMessage = message == null
                        ? AppLocale.t(PairActivity.this, UiText.t("配对失败，请重试。"), "Pairing failed. Please try again.")
                        : message;
                mainHandler.post(new Runnable() {
                    @Override
                    public void run() {
                        if (destroyed) {
                            return;
                        }
                        if (result != null) {
                            confirmAdd(result);
                        } else {
                            submitButton.setEnabled(true);
                            statusView.setText(resultMessage);
                        }
                    }
                });
            }
        }, "mini-native-pair");
        thread.start();
    }

    /**
     * 扫到一台之后先问一句（2026-12-09 多台电脑）：
     * "保存并使用" 会切过去；"仅保存" 只把它加进来，人还留在原来那台。
     */
    private void confirmAdd(final PairingStore.Credentials paired) {
        String name = paired.machine == null || paired.machine.trim().isEmpty()
                ? UiText.t("这台电脑") : paired.machine.trim();
        // 确认码必须和电脑屏幕上那行对上：对不上说明钥匙在半路被换过，这时候"配对成功"
        // 是假的。所以它不写在结果提示里（一闪就没了），而是摆在要人按的那个框里。
        String code = paired.keyFp == null ? "" : paired.keyFp.trim();
        String detail = code.length() == 8
                ? UiText.t("配对确认码：") + code.substring(0, 4) + " " + code.substring(4)
                + UiText.t("\n和电脑屏幕上那行对一下，一样才说明这把钥匙没被半路换掉。")
                : UiText.t("这次配对没有加密（旧二维码或旧版电脑端）。");
        new android.app.AlertDialog.Builder(this)
                .setTitle(UiText.t("添加「") + name + UiText.t("」？"))
                .setMessage(UiText.t("它会作为新电脑保存，已有的电脑不会被覆盖。\n\n") + detail)
                .setPositiveButton(UiText.t("保存并使用"), new android.content.DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(android.content.DialogInterface dialog, int which) {
                        applyPairing(paired, true);
                    }
                })
                .setNeutralButton(UiText.t("仅保存"), new android.content.DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(android.content.DialogInterface dialog, int which) {
                        applyPairing(paired, false);
                    }
                })
                .setNegativeButton(UiText.t("取消"), new android.content.DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(android.content.DialogInterface dialog, int which) {
                        submitButton.setEnabled(true);
                    }
                })
                .setCancelable(false)
                .show();
    }

    private void applyPairing(PairingStore.Credentials paired, boolean activate) {
        try {
            new PairingStore(this).save(paired, activate);
        } catch (java.security.GeneralSecurityException | java.io.IOException e) {
            submitButton.setEnabled(true);
            statusView.setText(UiText.t("保存失败，请重试。"));
            return;
        }
        Toast.makeText(this,
                AppLocale.t(this, UiText.t("配对成功。"), "Paired successfully."),
                Toast.LENGTH_SHORT).show();
        startActivity(new Intent(this, MainActivity.class));
        finish();
    }

    /** 配对链接解析结果；LineConfigActivity 也用它判断扫到的是不是完整配对码。 */
    static final class PairLink {
        final String baseUrl;
        final String grant;
        /** 二维码里的加密信息；老二维码没有这一项，值为 null（那条路照样能配对，只是不加密）。 */
        final E2ee.Pair e2ee;

        PairLink(String baseUrl, String grant) {
            this(baseUrl, grant, null);
        }

        PairLink(String baseUrl, String grant, E2ee.Pair e2ee) {
            this.baseUrl = baseUrl;
            this.grant = grant;
            this.e2ee = e2ee;
        }

        static PairLink parse(String text) {
            if (text == null || text.trim().isEmpty()) {
                throw new IllegalArgumentException(UiText.t("请先粘贴配对链接。"));
            }
            try {
                Uri uri = Uri.parse(text.trim());
                String scheme = uri.getScheme();
                String authority = uri.getEncodedAuthority();
                String grant = uri.getQueryParameter("grant");
                if (scheme == null
                        || !("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))
                        || uri.getHost() == null || authority == null) {
                    throw new IllegalArgumentException(UiText.t("配对链接必须是完整的 HTTP 或 HTTPS 地址。"));
                }
                if (grant == null || grant.isEmpty()) {
                    throw new IllegalArgumentException(UiText.t("链接里没有 grant，请复制完整的配对链接。"));
                }
                String baseUrl = new Uri.Builder().scheme(scheme)
                        .encodedAuthority(authority).build().toString();
                // 同时校验 base URL，后续地址池也沿用同一格式。
                new AddressPool.Entry(baseUrl, "");
                // `#` 后面是加密密钥：浏览器不会把它发给服务器，中继和日志也就看不到。
                E2ee.Pair e2ee = E2ee.parse(uri.getFragment());
                return new PairLink(baseUrl, grant, e2ee);
            } catch (IllegalArgumentException e) {
                if (e.getMessage() != null && e.getMessage().startsWith(UiText.t("配对"))) {
                    throw e;
                }
                if (e.getMessage() != null && e.getMessage().startsWith(UiText.t("链接"))) {
                    throw e;
                }
                throw new IllegalArgumentException(UiText.t("配对链接格式不正确，请重新复制。"));
            }
        }
    }

    @Override
    protected void onDestroy() {
        destroyed = true;
        super.onDestroy();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        IntentResult scan = IntentIntegrator.parseActivityResult(requestCode, resultCode, data);
        if (scan != null && scan.getContents() != null) {
            linkInput.setText(scan.getContents());
        }
    }
}

package com.dsh.miniremote;

import android.app.Dialog;
import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * 自己搭的对话框（2026-12-09）：系统 AlertDialog 在这台手机上会吃 Material You
 * 动态取色，弹出来是米黄色圆角块，和 App 的冷灰白底完全不搭。
 *
 * 观感按钱六给的规格：卡片 16dp 圆角、标题 20sp/600、输入框 10dp 圆角 + 固定 2dp 描边、
 * 按钮 44dp 高、主按钮实心蓝、删除实心红；内容可滚动，按钮栏固定在底部。
 * 改观感只改下面这组常量。
 */
final class MiniDialog {
    // 卡片
    private static final int CARD_MAX_WIDTH_DP = 328;
    private static final int CARD_RADIUS_DP = 16;
    private static final int CARD_PADDING_DP = 20;
    private static final float DIM_AMOUNT = 0.32f;
    // 文字
    private static final int TITLE_SP = 20;
    private static final int BODY_SP = 14;
    private static final int BODY_LINE_SP = 20;
    private static final int INPUT_SP = 16;
    private static final int COUNTER_SP = 12;
    private static final int BUTTON_SP = 15;
    private static final int COLOR_TITLE = 0xFF172033;
    private static final int COLOR_BODY = 0xFF5D6675;
    private static final int COLOR_HINT = 0xFF8A94A3;
    private static final int COLOR_INPUT_BG = 0xFFF7F9FC;
    private static final int COLOR_INPUT_STROKE = 0xFFD7DEE8;
    private static final int COLOR_PRIMARY = 0xFF2F6BD8;
    private static final int COLOR_PRIMARY_PRESSED = 0xFF2559B8;
    private static final int COLOR_DISABLED = 0xFFC9D4E6;
    private static final int COLOR_DANGER = 0xFFC83E3E;
    private static final int COLOR_DANGER_PRESSED = 0xFFA93232;
    private static final int COLOR_CANCEL_TEXT = 0xFF4B5563;
    private static final int NAME_MAX_LENGTH = 40;

    interface OnRename {
        void onRename(String name);
    }

    interface OnRemove {
        void onRemove();
    }

    private MiniDialog() {
    }

    static void rename(Context context, String current, final OnRename callback) {
        final Dialog dialog = base(context);
        LinearLayout root = card(context);

        LinearLayout content = new LinearLayout(context);
        content.setOrientation(LinearLayout.VERTICAL);
        content.addView(title(context, UiText.t("给电脑起个名字")));

        final EditText input = new EditText(context);
        String seed = current == null ? "" : current;
        if (seed.length() > NAME_MAX_LENGTH) {
            seed = seed.substring(0, NAME_MAX_LENGTH);
        }
        input.setText(seed);
        input.setSelection(input.getText().length());
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT);
        input.setImeOptions(EditorInfo.IME_ACTION_DONE);
        input.setTextSize(INPUT_SP);
        input.setTextColor(COLOR_TITLE);
        input.setHintTextColor(COLOR_HINT);
        input.setHint(UiText.t("电脑名称"));
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(NAME_MAX_LENGTH)});
        GradientDrawable box = new GradientDrawable();
        box.setColor(COLOR_INPUT_BG);
        box.setCornerRadius(dp(context, 10));
        // 固定 2dp 描边：聚焦只换颜色，不换宽度，避免文字跳动。
        box.setStroke(dp(context, 2), COLOR_INPUT_STROKE);
        input.setBackground(box);
        input.setPadding(dp(context, 12), dp(context, 10), dp(context, 12), dp(context, 10));
        final GradientDrawable inputBox = box;
        input.setOnFocusChangeListener(new View.OnFocusChangeListener() {
            @Override
            public void onFocusChange(View v, boolean hasFocus) {
                inputBox.setStroke(dp(v.getContext(), 2),
                        hasFocus ? COLOR_PRIMARY : COLOR_INPUT_STROKE);
            }
        });
        LinearLayout.LayoutParams inputParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(context, 48));
        inputParams.topMargin = dp(context, 16);
        content.addView(input, inputParams);

        final TextView error = new TextView(context);
        error.setTextSize(COUNTER_SP);
        error.setTextColor(COLOR_DANGER);
        error.setVisibility(View.GONE);
        LinearLayout.LayoutParams errorParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        errorParams.topMargin = dp(context, 6);
        content.addView(error, errorParams);

        final TextView counter = new TextView(context);
        counter.setTextSize(COUNTER_SP);
        counter.setTextColor(COLOR_HINT);
        counter.setGravity(Gravity.END);
        LinearLayout.LayoutParams counterParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        counterParams.topMargin = dp(context, 4);
        content.addView(counter, counterParams);

        final TextView save = filledButton(context, UiText.t("保存"), COLOR_PRIMARY, COLOR_PRIMARY_PRESSED);
        save.setEnabled(false);

        Runnable refresh = new Runnable() {
            @Override
            public void run() {
                String text = input.getText().toString().trim();
                counter.setText(input.getText().length() + "/" + NAME_MAX_LENGTH);
                boolean empty = text.isEmpty();
                save.setEnabled(!empty);
                save.setBackground(buttonBackground(save.getContext(), !empty,
                        COLOR_PRIMARY, COLOR_PRIMARY_PRESSED, COLOR_DISABLED));
                error.setVisibility(empty && input.getText().length() > 0 ? View.GONE : View.GONE);
            }
        };
        input.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {
            }

            @Override
            public void onTextChanged(CharSequence s, int start, int before, int count) {
            }

            @Override
            public void afterTextChanged(Editable s) {
                refresh.run();
            }
        });
        refresh.run();

        final Runnable commit = new Runnable() {
            @Override
            public void run() {
                String next = input.getText().toString().trim();
                if (next.isEmpty()) {
                    error.setText(UiText.t("请输入一个名字。"));
                    error.setVisibility(View.VISIBLE);
                    return;
                }
                dialog.dismiss();
                if (!next.equals(current)) {
                    callback.onRename(next);
                }
            }
        };
        input.setOnEditorActionListener(new TextView.OnEditorActionListener() {
            @Override
            public boolean onEditorAction(TextView v, int actionId, android.view.KeyEvent event) {
                if (actionId == EditorInfo.IME_ACTION_DONE) {
                    commit.run();
                    return true;
                }
                return false;
            }
        });
        save.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                commit.run();
            }
        });

        ScrollView scroll = new ScrollView(context);
        scroll.setFillViewport(false);
        scroll.addView(content, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        LinearLayout.LayoutParams scrollParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        scrollParams.weight = 0;
        root.addView(scroll, scrollParams);

        LinearLayout buttons = buttons(context);
        TextView cancel = textButton(context, UiText.t("取消"));
        cancel.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });
        buttons.addView(cancel);
        buttons.addView(save);
        root.addView(buttons, buttonsParams(context));

        dialog.setContentView(root);
        show(context, dialog, input);
    }

    static void remove(Context context, String name, final OnRemove callback) {
        final Dialog dialog = base(context);
        LinearLayout root = card(context);

        LinearLayout content = new LinearLayout(context);
        content.setOrientation(LinearLayout.VERTICAL);
        content.addView(title(context, UiText.t("删除「") + name + UiText.t("」？")));
        TextView body = new TextView(context);
        body.setText(UiText.t("只会从这部手机移除连接信息，不会关闭这台电脑，也不会影响其他电脑。"));
        body.setTextSize(BODY_SP);
        body.setTextColor(COLOR_BODY);
        body.setLineSpacing(dp(context, BODY_LINE_SP - BODY_SP), 1f);
        LinearLayout.LayoutParams bodyParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        bodyParams.topMargin = dp(context, 16);
        content.addView(body, bodyParams);

        ScrollView scroll = new ScrollView(context);
        scroll.addView(content, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(scroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LinearLayout buttons = buttons(context);
        TextView cancel = textButton(context, UiText.t("取消"));
        cancel.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });
        final TextView confirm = filledButton(context, UiText.t("删除"), COLOR_DANGER, COLOR_DANGER_PRESSED);
        confirm.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
                callback.onRemove();
            }
        });
        buttons.addView(cancel);
        buttons.addView(confirm);
        root.addView(buttons, buttonsParams(context));

        dialog.setContentView(root);
        show(context, dialog, null);
    }

    // ---- 拼装细节 ----

    private static Dialog base(Context context) {
        Dialog dialog = new Dialog(context);
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.requestFeature(Window.FEATURE_NO_TITLE);
            window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            WindowManager.LayoutParams params = window.getAttributes();
            params.dimAmount = DIM_AMOUNT;
            window.setAttributes(params);
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        }
        dialog.setCanceledOnTouchOutside(true);
        return dialog;
    }

    private static LinearLayout card(Context context) {
        LinearLayout card = new LinearLayout(context);
        card.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(Color.WHITE);
        bg.setCornerRadius(dp(context, CARD_RADIUS_DP));
        card.setBackground(bg);
        int pad = dp(context, CARD_PADDING_DP);
        card.setPadding(pad, pad, pad, pad);
        card.setElevation(dp(context, 8));
        return card;
    }

    private static TextView title(Context context, String text) {
        TextView view = new TextView(context);
        view.setText(text);
        view.setTextSize(TITLE_SP);
        view.setTextColor(COLOR_TITLE);
        view.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        view.setMaxLines(2);
        view.setEllipsize(android.text.TextUtils.TruncateAt.END);
        return view;
    }

    private static LinearLayout buttons(Context context) {
        LinearLayout row = new LinearLayout(context);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.END);
        return row;
    }

    private static LinearLayout.LayoutParams buttonsParams(Context context) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(context, 20);
        return params;
    }

    private static TextView textButton(Context context, String text) {
        TextView view = new TextView(context);
        view.setText(text);
        view.setTextSize(BUTTON_SP);
        view.setTextColor(COLOR_CANCEL_TEXT);
        view.setGravity(Gravity.CENTER);
        view.setMinWidth(dp(context, 88));
        view.setMinHeight(dp(context, 44));
        view.setPadding(dp(context, 16), 0, dp(context, 16), 0);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(context, 44));
        params.leftMargin = dp(context, 8);
        view.setLayoutParams(params);
        return view;
    }

    private static TextView filledButton(Context context, String text, int color, int pressed) {
        TextView view = new TextView(context);
        view.setText(text);
        view.setTextSize(BUTTON_SP);
        view.setTextColor(Color.WHITE);
        view.setGravity(Gravity.CENTER);
        view.setMinWidth(dp(context, 88));
        view.setMinHeight(dp(context, 44));
        view.setPadding(dp(context, 16), 0, dp(context, 16), 0);
        view.setBackground(buttonBackground(context, true, color, pressed, COLOR_DISABLED));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(context, 44));
        params.leftMargin = dp(context, 8);
        view.setLayoutParams(params);
        return view;
    }

    private static GradientDrawable buttonBackground(Context context, boolean enabled,
                                                     int color, int pressed, int disabled) {
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(enabled ? color : disabled);
        bg.setCornerRadius(dp(context, 10));
        return bg;
    }

    private static void show(Context context, Dialog dialog, final EditText input) {
        Window window = dialog.getWindow();
        if (window != null) {
            window.setLayout(cardWidth(context), ViewGroup.LayoutParams.WRAP_CONTENT);
        }
        dialog.show();
        if (input != null) {
            input.requestFocus();
            input.selectAll();
            Window win = dialog.getWindow();
            if (win != null) {
                win.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE
                        | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
            }
            input.post(new Runnable() {
                @Override
                public void run() {
                    InputMethodManager imm = (InputMethodManager) input.getContext()
                            .getSystemService(Context.INPUT_METHOD_SERVICE);
                    if (imm != null) {
                        imm.showSoftInput(input, InputMethodManager.SHOW_IMPLICIT);
                    }
                }
            });
        }
    }

    private static int cardWidth(Context context) {
        int screen = context.getResources().getDisplayMetrics().widthPixels;
        int margin = dp(context, 24) * 2;
        return Math.min(dp(context, CARD_MAX_WIDTH_DP), screen - margin);
    }

    private static int dp(Context context, int value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value,
                context.getResources().getDisplayMetrics()));
    }
}

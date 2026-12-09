package com.dsh.miniremote;

import android.app.Dialog;
import android.content.Context;
import android.text.Editable;
import android.text.InputFilter;
import android.text.TextWatcher;
import android.util.TypedValue;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.TextView;

/**
 * 改名与删除的两个对话框（2026-12-09）。
 *
 * 布局在 `res/layout/dialog_*.xml`，样式在 `values/styles.xml`，颜色在 `values/colors.xml`：
 * 改观感只改资源，不用动这里。为什么不用系统 AlertDialog：它的窗口底色和按钮会被
 * Material You 动态取色染成米黄/土黄，和 App 的冷灰白底完全不搭（用户 2026-12-09 反馈）。
 */
final class MiniDialog {
    private static final int NAME_MAX_LENGTH = 40;
    private static final int CARD_MAX_WIDTH_DP = 328;
    private static final int CARD_MARGIN_DP = 24;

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
        View root = LayoutInflater.from(context).inflate(R.layout.dialog_rename_computer, null);
        dialog.setContentView(root);

        ((TextView) root.findViewById(R.id.dialog_title)).setText(UiText.t("给电脑起个名字"));

        final EditText input = root.findViewById(R.id.dialog_input);
        String seed = current == null ? "" : current;
        if (seed.length() > NAME_MAX_LENGTH) {
            seed = seed.substring(0, NAME_MAX_LENGTH);
        }
        input.setHint(UiText.t("电脑名称"));
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(NAME_MAX_LENGTH)});
        input.setText(seed);
        input.setSelection(input.getText().length());

        final TextView counter = root.findViewById(R.id.dialog_counter);
        final TextView error = root.findViewById(R.id.dialog_error);
        final TextView save = root.findViewById(R.id.dialog_save);
        final TextView cancel = root.findViewById(R.id.dialog_cancel);
        save.setText(UiText.t("保存"));
        cancel.setText(UiText.t("取消"));

        final Runnable refresh = new Runnable() {
            @Override
            public void run() {
                counter.setText(input.getText().length() + "/" + NAME_MAX_LENGTH);
                save.setEnabled(!input.getText().toString().trim().isEmpty());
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
        save.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                commit.run();
            }
        });
        cancel.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });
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

        show(context, dialog, input);
    }

    static void remove(Context context, String name, final OnRemove callback) {
        final Dialog dialog = base(context);
        View root = LayoutInflater.from(context).inflate(R.layout.dialog_delete_computer, null);
        dialog.setContentView(root);

        ((TextView) root.findViewById(R.id.dialog_title)).setText(UiText.t("删除「") + name + UiText.t("」？"));
        ((TextView) root.findViewById(R.id.dialog_body)).setText(
                UiText.t("只会从这部手机移除连接信息，不会关闭这台电脑，也不会影响其他电脑。"));
        TextView cancel = root.findViewById(R.id.dialog_cancel);
        TextView confirm = root.findViewById(R.id.dialog_confirm);
        cancel.setText(UiText.t("取消"));
        confirm.setText(UiText.t("删除"));
        cancel.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
            }
        });
        confirm.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                dialog.dismiss();
                callback.onRemove();
            }
        });

        show(context, dialog, null);
    }

    private static Dialog base(Context context) {
        Dialog dialog;
        try {
            dialog = new Dialog(context, R.style.Theme_MiniRemote_Dialog);
        } catch (RuntimeException err) {
            // 主题资源出问题时不要连带把 App 弄崩：退回系统默认对话框样式，内容仍然是我们的。
            android.util.Log.w("MiniDialog", "自定义主题不可用，退回系统样式：" + err);
            dialog = new Dialog(context);
        }
        Window window = dialog.getWindow();
        if (window != null) {
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        }
        dialog.setCanceledOnTouchOutside(true);
        return dialog;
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
        int margin = Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP,
                CARD_MARGIN_DP * 2, context.getResources().getDisplayMetrics()));
        int max = Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP,
                CARD_MAX_WIDTH_DP, context.getResources().getDisplayMetrics()));
        return Math.min(max, screen - margin);
    }
}

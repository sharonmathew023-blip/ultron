package com.bysharon.ultronwidget;

import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

/** Small launcher/setup screen for users whose launchers support pinning widgets. */
public final class MainActivity extends Activity {
    @Override public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        LinearLayout screen = new LinearLayout(this);
        screen.setOrientation(LinearLayout.VERTICAL);
        screen.setGravity(Gravity.CENTER);
        screen.setPadding(dp(24), dp(24), dp(24), dp(24));
        screen.setBackgroundColor(Color.rgb(28, 29, 26));
        if (Build.VERSION.SDK_INT >= 35) {
            screen.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout());
                screen.setPadding(dp(24) + bars.left, dp(24) + bars.top,
                        dp(24) + bars.right, dp(24) + bars.bottom);
                return insets;
            });
        }
        TextView title = new TextView(this);
        title.setText(R.string.app_name);
        title.setTextSize(29);
        title.setTextColor(Color.rgb(242, 239, 231));
        title.setGravity(Gravity.CENTER);
        screen.addView(title);
        TextView summary = new TextView(this);
        summary.setText("Quick access to Chat, Research and Create. Your Google sign-in and conversations stay in your browser.");
        summary.setTextSize(16);
        summary.setTextColor(Color.rgb(216, 168, 128));
        summary.setGravity(Gravity.CENTER);
        summary.setPadding(0, dp(12), 0, dp(24));
        screen.addView(summary);
        Button add = new Button(this);
        add.setText(R.string.add_widget);
        add.setOnClickListener(v -> pinWidget());
        screen.addView(add);
        Button open = new Button(this);
        open.setText(R.string.open_ultron);
        open.setOnClickListener(v -> {
            try {
                startActivity(UltronWidgetProvider.browserIntent(UltronLinks.Destination.HOME));
            } catch (ActivityNotFoundException ex) {
                Toast.makeText(this, "Install a browser to open ULTRON.", Toast.LENGTH_LONG).show();
            }
        });
        screen.addView(open);
        TextView note = new TextView(this);
        note.setText("You can also long-press an empty area of your home screen, choose Widgets, then select ULTRON Quick Actions.");
        note.setGravity(Gravity.CENTER);
        note.setTextColor(Color.LTGRAY);
        note.setTextSize(13);
        note.setPadding(0, dp(24), 0, 0);
        screen.addView(note);
        setContentView(screen);
    }

    private int dp(int dp) {
        return Math.round(dp * getResources().getDisplayMetrics().density);
    }

    private void pinWidget() {
        if (Build.VERSION.SDK_INT >= 26) {
            AppWidgetManager manager = AppWidgetManager.getInstance(this);
            if (manager.isRequestPinAppWidgetSupported() &&
                    manager.requestPinAppWidget(new ComponentName(this, UltronWidgetProvider.class), null, null)) {
                return;
            }
        }
        Toast.makeText(this, "Add ULTRON Quick Actions using your launcher's Widgets menu.", Toast.LENGTH_LONG).show();
    }
}

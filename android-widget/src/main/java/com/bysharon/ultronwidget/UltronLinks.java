package com.bysharon.ultronwidget;

/** Only public UI navigation is allowed. Never add credentials, prompt text, or arbitrary URLs. */
final class UltronLinks {
    static final String HOME = "https://sharonmathew023-blip.github.io/ultron/";

    enum Destination {
        HOME(""), CHAT("#widget=chat"), RESEARCH("#widget=research"), CREATE("#widget=create");

        final String fragment;
        Destination(String fragment) { this.fragment = fragment; }
        String url() { return UltronLinks.HOME + fragment; }
    }

    private UltronLinks() {}
}

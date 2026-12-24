package com.example;

public final class Codes {
    public static final String ACTIVE = "1";
    public static final int LEVEL = 10;
    public static String unknown = System.getProperty("kind");

    private static final String CLOSED_CODE = "9";
    public static final Status CLOSED = new Status(CLOSED_CODE);

    private Codes() {
    }
}

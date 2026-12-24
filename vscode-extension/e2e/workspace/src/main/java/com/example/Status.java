package com.example;

import com.example.base.ValueObject;

public final class Status extends ValueObject {
    private final String code;

    public Status(String code) {
        this.code = code;
    }

    public String getCode() {
        return code;
    }

    @Override
    protected Object value() {
        return code;
    }
}

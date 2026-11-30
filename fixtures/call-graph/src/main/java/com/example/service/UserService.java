package com.example.service;

import java.util.Map;

public interface UserService {
    Map<String, Object> getUser(long id);

    void rename(long id, String name);
}

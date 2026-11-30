package com.example.batch;

import com.example.service.UserService;
import org.springframework.scheduling.annotation.Scheduled;

public class UserReportJob {
    private final UserService userService;

    public UserReportJob(UserService userService) {
        this.userService = userService;
    }

    @Scheduled(cron = "0 0 3 * * *")
    public void run() {
        userService.getUser(1L);
    }
}
